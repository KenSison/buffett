import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

// 1. .envファイルをパースしてprocess.envにセットする簡易ローダー
const envPath = path.resolve(process.cwd(), '.env');
if (fs.existsSync(envPath)) {
  const envContent = fs.readFileSync(envPath, 'utf8');
  envContent.split(/\r?\n/).forEach(line => {
    if (!line || line.trim().startsWith('#')) return;
    const match = line.match(/^\s*([\w.-]+)\s*=\s*(.*)?\s*$/);
    if (match) {
      const key = match[1];
      let value = match[2] || '';
      // クォーテーションのトリム
      if (value.startsWith("'") && value.endsWith("'")) {
        value = value.slice(1, -1);
      } else if (value.startsWith('"') && value.endsWith('"')) {
        value = value.slice(1, -1);
      }
      process.env[key] = value.trim();
    }
  });
}

// 必要な環境変数のチェック
const serviceAccountKeyStr = process.env.GOOGLE_SERVICE_ACCOUNT_KEY;
const spreadsheetId = process.env.SPREADSHEET_ID;
const sheetName = process.env.SHEET_NAME || 'master';

if (!serviceAccountKeyStr || !spreadsheetId) {
  console.error('Error: GOOGLE_SERVICE_ACCOUNT_KEY or SPREADSHEET_ID is not defined in .env');
  process.exit(1);
}

// 2. サービスアカウント認証用のJWTトークンの生成
async function getAccessToken(serviceAccount) {
  const header = {
    alg: 'RS256',
    typ: 'JWT',
  };
  const now = Math.floor(Date.now() / 1000);
  const claim = {
    iss: serviceAccount.client_email,
    scope: 'https://www.googleapis.com/auth/spreadsheets.readonly',
    aud: 'https://oauth2.googleapis.com/token',
    exp: now + 3600,
    iat: now,
  };

  const encode = (obj) =>
    Buffer.from(JSON.stringify(obj))
      .toString('base64')
      .replace(/=/g, '')
      .replace(/\+/g, '-')
      .replace(/\//g, '_');

  const signatureInput = `${encode(header)}.${encode(claim)}`;

  // RSA-SHA256署名
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(signatureInput);
  const signature = signer.sign(serviceAccount.private_key, 'base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');

  const jwt = `${signatureInput}.${signature}`;

  // アクセストークンの要求
  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: jwt,
    }),
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`Failed to get access token: ${response.status} - ${errText}`);
  }

  const data = await response.json();
  return data.access_token;
}

// 3. メイン処理
async function main() {
  try {
    console.log('Authenticating with Google API...');
    const serviceAccount = JSON.parse(serviceAccountKeyStr);
    const accessToken = await getAccessToken(serviceAccount);

    console.log(`Fetching data from Spreadsheet (ID: ${spreadsheetId}, Sheet: ${sheetName})...`);
    const sheetsUrl = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${encodeURIComponent(sheetName)}`;

    const response = await fetch(sheetsUrl, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
    });

    if (!response.ok) {
      const errText = await response.text();
      throw new Error(`Failed to fetch spreadsheet data: ${response.status} - ${errText}`);
    }

    const data = await response.json();
    const rows = data.values;

    if (!rows || rows.length <= 1) {
      throw new Error('No data found or sheet is empty.');
    }

    // 4. データ整形
    const headers = rows[0].map(h => h.trim());
    const companyData = {};

    for (let i = 1; i < rows.length; i++) {
      const row = rows[i];
      if (!row || row.length === 0) continue;

      const item = {};
      headers.forEach((header, index) => {
        item[header] = row[index] !== undefined ? row[index].toString().trim() : '';
      });

      // statusがactiveでなければスキップ
      if (item.status !== 'active') {
        continue;
      }

      const companyId = item.company_id;
      const companyName = item.company_name;
      const planId = item.plan_id;
      const planName = item.plan_name;
      const planType = item.plan_type;

      if (!companyId || !planId) continue;

      if (!companyData[companyId]) {
        companyData[companyId] = {
          name: companyName,
          plans: {}
        };
      }

      const plan = {
        name: planName,
        type: planType,
        basicFees: {}
      };

      // 基本料金マッピング
      const feeKeys = {
        "basic_fee_10": "10",
        "basic_fee_15": "15",
        "basic_fee_20": "20",
        "basic_fee_30": "30",
        "basic_fee_40": "40",
        "basic_fee_50": "50",
        "basic_fee_60": "60",
        "basic_fee_6k": "6k",
        "basic_fee_10k": "10k"
      };
      for (const [colName, appKey] of Object.entries(feeKeys)) {
        if (item[colName] && item[colName] !== '') {
          plan.basicFees[appKey] = parseFloat(item[colName]);
        }
      }

      // 料金タイプ別
      if (planType === 'tiered') {
        plan.tiers = [];
        if (item.tier1_limit && item.tier1_rate) {
          plan.tiers.push({ limit: parseFloat(item.tier1_limit), rate: parseFloat(item.tier1_rate) });
        }
        if (item.tier2_limit && item.tier2_rate) {
          plan.tiers.push({ limit: parseFloat(item.tier2_limit), rate: parseFloat(item.tier2_rate) });
        }
        if (item.tier3_rate) {
          // JSONはInfinityをサポートしていないため文字列で保存。main.js側で復元する。
          plan.tiers.push({ limit: 'Infinity', rate: parseFloat(item.tier3_rate) });
        }
      } else if (planType === 'time-of-use') {
        if (item.day_rate) {
          plan.dayRate = parseFloat(item.day_rate);
        }
        if (item.night_rate) {
          plan.nightRate = parseFloat(item.night_rate);
        }
      }

      companyData[companyId].plans[planId] = plan;
    }

    // 5. 保存先ディレクトリの作成と書き込み
    const dataDir = path.resolve(process.cwd(), 'src/data');
    if (!fs.existsSync(dataDir)) {
      fs.mkdirSync(dataDir, { recursive: true });
    }

    const outputPath = path.join(dataDir, 'masterCompanies.json');
    fs.writeFileSync(outputPath, JSON.stringify(companyData, null, 2), 'utf8');

    console.log(`Successfully generated master data: ${outputPath}`);
  } catch (error) {
    console.error('Failed to fetch and process master data:', error);
    process.exit(1);
  }
}

main();
