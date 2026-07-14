import './style.css';
import Chart from 'chart.js/auto';

// DEPRECATED: スプレッドシート連携とマスタデータ構築 (将来的に削除予定)
import MASTER_COMPANIES_RAW from './data/masterCompanies.json';
const MASTER_COMPANIES = {};
for (const [companyId, company] of Object.entries(MASTER_COMPANIES_RAW)) {
  const plans = {};
  for (const [planId, plan] of Object.entries(company.plans)) {
    const processedPlan = { ...plan };
    if (plan.type === 'tiered' && plan.tiers) {
      processedPlan.tiers = plan.tiers.map(t => ({
        limit: t.limit === 'Infinity' ? Infinity : t.limit,
        rate: t.rate
      }));
    }
    plans[planId] = processedPlan;
  }
  MASTER_COMPANIES[companyId] = {
    name: company.name,
    plans: plans
  };
}

// DEPRECATED: 生活パターン別の昼夜比率定義 (将来的に削除予定)
const LIFESTYLE_RATIOS = {
  "standard": { day: 0.5, night: 0.5 },
  "night": { day: 0.3, night: 0.7 },
  "day": { day: 0.6, night: 0.4 }
};

// 契約アンペアとデフォルト基本料金のマッピング
const DEFAULT_BASIC_FEES = {
  "10": 310,
  "15": 470,
  "20": 620,
  "30": 930,
  "40": 1250,
  "50": 1560,
  "60": 1870
};

// グラフ表示の状態管理
let chartType = 'bar';     // 'bar' | 'line'
let chartPeriod = 'year';  // 'year' (40年) | 'month' (12ヶ月)
let chartMetric = 'cost';  // 'cost' (電気代) | 'kwh' (使用量)
let chartYearPage = 1;     // 1: 1-10年, 2: 11-20年, 3: 21-30年, 4: 31-40年

let chartInstance = null;

let activePatterns = [];
let nextPatternId = 1;

function createDefaultPattern() {
  const id = nextPatternId++;
  return {
    id: id,
    name: `パターン ${id}`,
    type: 'A',
    solarKw: 4.5,
    batteryKwh: 7.0,
    soc: 0.9,
    exportRate: 16.0,
    exportKwh: 150,
    epv: 15.0,
    dday: 8.0,
    dnight: 10.0,
    enableNightCharge: false,
    nightChargeKwh: 3.0,
    initialInvestment: 1800000,
    purchaseMethod: 'cash',
    downPayment: 0,
    loanYears: 15,
    loanMonths: 0,
    loanRate: 2.0,
    warrantyYears: 15
  };
}

// 1.8 ローン支払額計算関数 (元利均等返済)
function calculateMonthlyLoan(principal, annualRate, totalMonths) {
  if (principal <= 0 || totalMonths <= 0) return 0;
  if (annualRate <= 0) return principal / totalMonths;
  const monthlyRate = (annualRate / 100.0) / 12.0;
  return principal * (monthlyRate * Math.pow(1 + monthlyRate, totalMonths)) / (Math.pow(1 + monthlyRate, totalMonths) - 1);
}

// 1.9 季節別電力量分配
function allocateSeasonalKwh(avgKwh) {
  const monthFactors = [
    1.4, // 1月 (冬)
    1.4, // 2月 (冬)
    1.4, // 3月 (冬)
    0.8, // 4月 (中間)
    0.8, // 5月 (中間)
    1.2, // 6月 (夏)
    1.2, // 7月 (夏)
    1.2, // 8月 (夏)
    1.2, // 9月 (夏)
    1.2, // 10月 (夏)
    0.8, // 11月 (中間)
    1.4  // 12月 (冬)
  ];
  const factorSum = monthFactors.reduce((a, b) => a + b, 0);
  const multiplier = (avgKwh * 12) / factorSum;
  return monthFactors.map(f => f * multiplier);
}

// 1.10 季節変動を反映した年間詳細計算
function calculateDetailedYearlyBill(
  avgPurchaseKwh,
  pattern,
  levyAndAdj,
  planType,
  rates,
  basicFee,
  degradationSolar = 1.0,
  degradationBattery = 1.0
) {
  const monthlyPurchases = allocateSeasonalKwh(avgPurchaseKwh);
  let totalBill = 0;
  let totalExportIncome = 0;
  let totalPurchaseKwh = 0;
  const monthlyBills = [];
  const monthlyKwhs = [];

  for (let m = 0; m < 12; m++) {
    const mPurchase = monthlyPurchases[m];

    if (!pattern) {
      // 現状 (導入なし)
      const mBase = calculateBaseBill(mPurchase, planType, rates, basicFee, null, m);
      const mBill = mBase.basicFee + mBase.energyCharge + levyAndAdj;
      totalBill += mBill;
      totalPurchaseKwh += mPurchase;
      monthlyBills.push(mBill);
      monthlyKwhs.push(mPurchase);
    } else {
      // パターンA/B/C
      // 経年劣化を反映したパラメータ
      const epv = pattern.epv * degradationSolar;
      const dday = pattern.dday;
      const dnight = pattern.dnight;
      const bMax = pattern.batteryKwh * degradationBattery;
      const bStart = bMax * pattern.soc; // 開始時蓄電残量

      let gridBuyDay = 0;
      let gridBuyNight = 0;
      let gridSell = 0;

      if (pattern.type === 'A') {
        // STEP 1: 日中
        if (epv >= dday) {
          gridBuyDay = 0;
          gridSell = epv - dday;
        } else {
          gridBuyDay = dday - epv;
          gridSell = 0;
        }
        // STEP 2: 夜間
        gridBuyNight = dnight;
      } else {
        // パターンB, C (どちらも太陽光＋蓄電池として扱う)
        // STEP 1: 日中
        const eSurplus = epv - dday;
        let chargeDay = 0;
        if (eSurplus < 0) {
          gridBuyDay = Math.abs(eSurplus);
          chargeDay = 0;
          gridSell = 0;
        } else {
          gridBuyDay = 0;
          chargeDay = Math.min(eSurplus, bMax - bStart);
          gridSell = eSurplus - chargeDay;
        }
        const bMid = bStart + chargeDay;

        // STEP 2: 夜間
        let discharge = 0;
        let gridBuyNightConsumption = 0;
        let bAfterDischarge = 0;

        if (bMid >= dnight) {
          discharge = dnight;
          gridBuyNightConsumption = 0;
          bAfterDischarge = bMid - dnight;
        } else {
          discharge = bMid;
          gridBuyNightConsumption = dnight - bMid;
          bAfterDischarge = 0;
        }

        // オプション：夜間の買電による蓄電処理
        let chargeNight = 0;
        if (pattern.enableNightCharge) {
          chargeNight = Math.min(pattern.nightChargeKwh, bMax - bAfterDischarge);
        }
        const gridBuyNightCharge = chargeNight;

        gridBuyNight = gridBuyNightConsumption + gridBuyNightCharge;
      }

      // 日次買電・売電を月次（30倍）にする
      const mGridBuyDay = gridBuyDay * 30;
      const mGridBuyNight = gridBuyNight * 30;
      
      // 売電量は、手入力の売電量(exportKwh)があればそれを優先し劣化を反映。
      // 入力されていなければ、STEP1/2で計算された売電量を劣化込みで使う。
      let mGridSell = 0;
      if (pattern.exportKwh !== undefined && pattern.exportKwh !== null && !isNaN(pattern.exportKwh) && pattern.exportKwh > 0) {
        mGridSell = pattern.exportKwh * degradationSolar;
      } else {
        mGridSell = gridSell * 30;
      }

      // 料金計算
      const mNewPurchase = mGridBuyDay + mGridBuyNight;
      
      // 時間帯別料金の場合、mGridBuyDay と mGridBuyNight をそのまま昼夜に割り当てる
      let mBase = { basicFee: 0, energyCharge: 0 };
      if (planType === 'tou') {
        const isSummerMonth = (m >= 5 && m <= 9);
        const dayRate = isSummerMonth ? (rates.daySummer || 0) : (rates.day || 0);

        // 夜間買電を深夜帯と朝晩帯の比率で按分
        const nightInput = rates.nightKwh || 0;
        const morningEveningInput = rates.morningEveningKwh || 0;
        const totalNightInput = nightInput + morningEveningInput;
        
        let mNightKwh = 0;
        let mMorningEveningKwh = 0;
        if (totalNightInput > 0) {
          mNightKwh = mGridBuyNight * (nightInput / totalNightInput);
          mMorningEveningKwh = mGridBuyNight * (morningEveningInput / totalNightInput);
        } else {
          mNightKwh = mGridBuyNight; // デフォルトすべて深夜帯
        }

        const energyCharge = (mGridBuyDay * dayRate) +
                             (mNightKwh * (rates.night || 0)) +
                             (mMorningEveningKwh * (rates.morningEvening || 0));
        mBase = { basicFee, energyCharge };
      } else {
        // 従量料金プラン（3段階）の場合は、mNewPurchase をそのまま段階料金に適用
        mBase = calculateBaseBill(mNewPurchase, planType, rates, basicFee, null, m);
      }

      // STEP 3: 収支計算
      const mBill = mBase.basicFee + mBase.energyCharge + levyAndAdj - (mGridSell * pattern.exportRate);

      totalBill += mBill;
      totalExportIncome += mGridSell * pattern.exportRate;
      totalPurchaseKwh += mNewPurchase;

      monthlyBills.push(mBill);
      monthlyKwhs.push(mNewPurchase);
    }
  }

  return {
    yearlyBill: totalBill,
    yearlyExportIncome: totalExportIncome,
    yearlyPurchaseKwh: totalPurchaseKwh,
    monthlyBills,
    monthlyKwhs
  };
}

// 2. 電気基本＆従量料金の計算関数 (電力会社・プラン・契約容量・生活パターン連動)
function calculateBaseBill(kwh, planType, rates, basicFee, lifestyleId, m) {
  let energyCharge = 0;
  
  if (planType === "tiered") {
    let remainingKwh = kwh;
    const tierLimits = [120, 300, Infinity];
    let prevLimit = 0;
    for (let i = 0; i < rates.length; i++) {
      const limit = tierLimits[i];
      const rate = rates[i];
      let tierKwh = Math.min(remainingKwh, limit - prevLimit);
      energyCharge += tierKwh * rate;
      remainingKwh -= tierKwh;
      prevLimit = limit;
      if (remainingKwh <= 0) break;
    }
  } else if (planType === "tou") {
    // 6〜10月 (0-indexedで 5, 6, 7, 8, 9) は夏場
    const isSummerMonth = (m >= 5 && m <= 9);
    
    const nightKwh = rates.nightKwh || 0;
    const morningEveningKwh = rates.morningEveningKwh || 0;
    const dayKwh = isSummerMonth ? (rates.daySummerKwh || 0) : (rates.dayKwh || 0);
    
    const totalInputKwh = nightKwh + morningEveningKwh + dayKwh;
    
    if (totalInputKwh > 0) {
      const nightRatio = nightKwh / totalInputKwh;
      const morningEveningRatio = morningEveningKwh / totalInputKwh;
      const dayRatio = dayKwh / totalInputKwh;
      
      const mNightKwh = kwh * nightRatio;
      const mMorningEveningKwh = kwh * morningEveningRatio;
      const mDayKwh = kwh * dayRatio;
      
      const dayRate = isSummerMonth ? (rates.daySummer || 0) : (rates.day || 0);
      
      energyCharge = (mNightKwh * (rates.night || 0)) + 
                     (mMorningEveningKwh * (rates.morningEvening || 0)) + 
                     (mDayKwh * dayRate);
    }
  }
  
  return { basicFee, energyCharge };
}

// 3. 通貨フォーマットヘルパー
function formatYen(val) {
  return "¥" + Math.round(val).toLocaleString('ja-JP');
}

// 3.1 料金プラン情報の表示処理
function renderPlanInfo(companyId, planId, capacity, lifestyleId) {
  const infoEl = document.getElementById('plan-info-display');
  if (!infoEl) return;
  
  const company = MASTER_COMPANIES[companyId];
  const plan = company ? company.plans[planId] : null;
  
  if (!plan) {
    infoEl.classList.add('hidden');
    return;
  }
  
  const basic = plan.basicFees[capacity] || 0;
  let detailHtml = `<div class="font-bold text-slate-200 mb-1">適用中のプラン単価</div>`;
  detailHtml += `<div>基本料金: <span class="font-mono text-white">${formatYen(basic)}</span>/月</div>`;
  
  if (plan.type === "tiered") {
    detailHtml += `<div class="mt-1">従量料金 (段階制):</div>`;
    detailHtml += `<div class="pl-2 space-y-0.5 font-mono text-[11px]">`;
    plan.tiers.forEach((t, i) => {
      const prevLimit = i === 0 ? 0 : plan.tiers[i-1].limit;
      const rangeText = t.limit === Infinity ? `${prevLimit}kWh超` : `${prevLimit}〜${t.limit}kWh`;
      detailHtml += `<div>• ${rangeText}: ${t.rate.toFixed(2)}円/kWh</div>`;
    });
    detailHtml += `</div>`;
  } else if (plan.type === "time-of-use") {
    const ratio = LIFESTYLE_RATIOS[lifestyleId] || { day: 0.5, night: 0.5 };
    detailHtml += `<div class="mt-1">従量料金 (時間帯別):</div>`;
    detailHtml += `<div class="pl-2 space-y-0.5 text-[11px]">`;
    detailHtml += `<div>• 昼間単価: <span class="font-mono text-white">${plan.dayRate.toFixed(2)}円</span> (比率 ${(ratio.day * 100).toFixed(0)}%)</div>`;
    detailHtml += `<div>• 夜間単価: <span class="font-mono text-white">${plan.nightRate.toFixed(2)}円</span> (比率 ${(ratio.night * 100).toFixed(0)}%)</div>`;
    detailHtml += `</div>`;
  }
  
  infoEl.innerHTML = detailHtml;
  infoEl.classList.remove('hidden');
}

// 3.2 電力プラン選択肢の動的更新
function updatePlanOptions(companyId) {
  const planSelect = document.getElementById('plan-select');
  if (!planSelect) return;
  
  planSelect.innerHTML = "";
  const company = MASTER_COMPANIES[companyId];
  if (company && company.plans) {
    for (const [planId, plan] of Object.entries(company.plans)) {
      const opt = document.createElement('option');
      opt.value = planId;
      opt.textContent = `${company.name} - ${plan.name}`;
      planSelect.appendChild(opt);
    }
  }
}

// 4. シミュレーションメイン処理
function runSimulation() {
  // 入力値の取得
  const planType = document.getElementById('plan-type-input').value;
  
  // 単価および電力量の取得
  let rates = null;
  let monthlyPurchase = 0;
  if (planType === 'tiered') {
    rates = [
      parseFloat(document.getElementById('rate-tier1').value) || 0,
      parseFloat(document.getElementById('rate-tier2').value) || 0,
      parseFloat(document.getElementById('rate-tier3').value) || 0
    ];
    monthlyPurchase = parseFloat(document.getElementById('purchase-input').value) || 0;
  } else {
    rates = {
      night: parseFloat(document.getElementById('rate-tou-night').value) || 0,
      morningEvening: parseFloat(document.getElementById('rate-tou-morning-evening').value) || 0,
      day: parseFloat(document.getElementById('rate-tou-day').value) || 0,
      daySummer: parseFloat(document.getElementById('rate-tou-day-summer').value) || 0,
      
      nightKwh: parseFloat(document.getElementById('kwh-tou-night').value) || 0,
      morningEveningKwh: parseFloat(document.getElementById('kwh-tou-morning-evening').value) || 0,
      dayKwh: parseFloat(document.getElementById('kwh-tou-day').value) || 0,
      daySummerKwh: parseFloat(document.getElementById('kwh-tou-day-summer').value) || 0
    };
    
    // 通常月と夏場月の加重平均（通常月7ヶ月、夏場月5ヶ月）を基準の月間購入電力量とする
    const normalTotal = rates.nightKwh + rates.morningEveningKwh + rates.dayKwh;
    const summerTotal = rates.nightKwh + rates.morningEveningKwh + rates.daySummerKwh;
    monthlyPurchase = (normalTotal * 7 + summerTotal * 5) / 12;
  }

  const basicFee = parseFloat(document.getElementById('basic-fee-input')?.value) || 0;
  const fuelAdj = parseFloat(document.getElementById('fuel-adj-input')?.value) || 0;
  const renewableLevy = parseFloat(document.getElementById('renewable-levy-input')?.value) || 0;
  const levyAndAdj = fuelAdj + renewableLevy;

  // ----------------------------------------------------
  // 40年長期劣化キャッシュフローシミュレーション
  // ----------------------------------------------------
  
  // 各パターンの40年分蓄積データ
  const p0History = []; // 現状
  const patternHistories = activePatterns.map(() => []);
  
  // 累積キャッシュフロー（投資回収スパン検知用）
  const patternCumulativeCFs = activePatterns.map(p => p.purchaseMethod === 'loan' ? -p.downPayment : -p.initialInvestment);
  const patternPaybackYears = activePatterns.map(() => null);

  // 1年目の月次データ保持用（月次グラフ用）
  let firstYearMonthlyDataP0 = null;
  const patternFirstYearMonthlyDatas = activePatterns.map(() => null);

  for (let year = 1; year <= 40; year++) {
    // 経年劣化係数
    const degSolar = Math.pow(0.995, year - 1); // 毎年0.5%低下
    const degBattery = Math.pow(0.985, year - 1); // 毎年1.5%低下

    // 現状 (導入なし)
    const p0Calc = calculateDetailedYearlyBill(monthlyPurchase, null, levyAndAdj, planType, rates, basicFee, 1.0, 1.0);
    p0History.push({ cost: p0Calc.yearlyBill, kwh: p0Calc.yearlyPurchaseKwh });
    if (year === 1) {
      firstYearMonthlyDataP0 = p0Calc;
    }

    // 各アクティブパターンの計算
    activePatterns.forEach((p, idx) => {
      const pCalc = calculateDetailedYearlyBill(
        monthlyPurchase, p, levyAndAdj, planType, rates, basicFee, degSolar, degBattery
      );

      if (year === 1) {
        patternFirstYearMonthlyDatas[idx] = pCalc;
      }

      // メンテナンスコスト (保証翌年)
      const maintenanceCost = (year === p.warrantyYears + 1) ? 200000 : 0;
      
      // ローン返済
      let paidMonthsThisYear = 0;
      if (p.purchaseMethod === 'loan') {
        const totalLoanMonths = (p.loanYears * 12) + p.loanMonths;
        const startMonthOfThisYear = (year - 1) * 12;
        if (totalLoanMonths > startMonthOfThisYear) {
          paidMonthsThisYear = Math.min(12, totalLoanMonths - startMonthOfThisYear);
        }
      }
      const loanPrincipal = p.initialInvestment - p.downPayment;
      const monthlyLoanPayment = calculateMonthlyLoan(loanPrincipal, p.loanRate, (p.loanYears * 12) + p.loanMonths);
      const loanRepayment = paidMonthsThisYear * monthlyLoanPayment;

      const pSavings = p0Calc.yearlyBill - pCalc.yearlyBill;
      const pCF = pSavings - loanRepayment - maintenanceCost;

      patternCumulativeCFs[idx] += pCF;

      if (patternPaybackYears[idx] === null && patternCumulativeCFs[idx] >= 0) {
        patternPaybackYears[idx] = year;
      }

      patternHistories[idx].push({ cost: pCalc.yearlyBill, kwh: pCalc.yearlyPurchaseKwh });
    });
  }

  // 現状 (導入なし) の月次・年次表示
  const p0FirstYearBill = firstYearMonthlyDataP0.yearlyBill;
  const p0MonthlyBill = p0FirstYearBill / 12;

  // グラフ描画データの決定
  let labels = [];
  let p0Data = [];
  const patternsData = activePatterns.map(() => []);
  let labelSuffix = chartMetric === 'cost' ? '円' : 'kWh';

  const pagerContainer = document.getElementById('year-pager-container');
  if (chartPeriod === 'year') {
    if (pagerContainer) pagerContainer.classList.remove('hidden');
    const startYear = (chartYearPage - 1) * 10 + 1;
    const endYear = startYear + 9;
    for (let y = startYear; y <= endYear; y++) labels.push(`${y}年目`);
    const sliceStart = (chartYearPage - 1) * 10;
    const sliceEnd = sliceStart + 10;
    p0Data = p0History.slice(sliceStart, sliceEnd).map(h => chartMetric === 'cost' ? h.cost : h.kwh);
    activePatterns.forEach((p, idx) => {
      patternsData[idx] = patternHistories[idx].slice(sliceStart, sliceEnd).map(h => chartMetric === 'cost' ? h.cost : h.kwh);
    });
  } else {
    if (pagerContainer) pagerContainer.classList.add('hidden');
    // 12ヶ月詳細
    labels = ["1月", "2月", "3月", "4月", "5月", "6月", "7月", "8月", "9月", "10月", "11月", "12月"];
    p0Data = chartMetric === 'cost' ? firstYearMonthlyDataP0.monthlyBills : firstYearMonthlyDataP0.monthlyKwhs;
    activePatterns.forEach((p, idx) => {
      patternsData[idx] = chartMetric === 'cost'
        ? patternFirstYearMonthlyDatas[idx].monthlyBills
        : patternFirstYearMonthlyDatas[idx].monthlyKwhs;
    });
  }

  updateChart(labels, p0Data, patternsData, labelSuffix);

  // グラフ下のカード表示エリア更新
  updateCards(p0MonthlyBill, patternFirstYearMonthlyDatas, patternPaybackYears, patternCumulativeCFs);
}

// 5. Chart.js 描画関数
function updateChart(labels, p0Data, patternsData, suffix) {
  const ctx = document.getElementById('myChart');
  if (!ctx) return;

  const colors = {
    A: {
      bg: 'rgba(20, 184, 166, 0.75)',
      border: 'rgb(20, 184, 166)'
    },
    B: {
      bg: 'rgba(168, 85, 247, 0.75)',
      border: 'rgb(168, 85, 247)'
    },
    C: {
      bg: 'rgba(245, 158, 11, 0.75)',
      border: 'rgb(245, 158, 11)'
    }
  };

  const datasets = [
    {
      label: '現状 (導入なし)',
      data: p0Data,
      backgroundColor: 'rgba(148, 163, 184, 0.65)',
      borderColor: 'rgb(148, 163, 184)',
      borderWidth: 1.5,
      borderRadius: chartType === 'bar' ? 4 : 0,
      tension: 0.15,
      fill: false
    }
  ];

  activePatterns.forEach((p, idx) => {
    const typeLabel = p.type === 'A' ? '太陽光のみ' : (p.type === 'B' ? '既存太陽光+蓄電池' : '同時導入');
    const color = colors[p.type] || colors.A;
    datasets.push({
      label: `${p.name || `パターン ${idx + 1}`} (${typeLabel})`,
      data: patternsData[idx],
      backgroundColor: color.bg,
      borderColor: color.border,
      borderWidth: 1.5,
      borderRadius: chartType === 'bar' ? 4 : 0,
      tension: 0.15,
      fill: false
    });
  });

  if (chartInstance) {
    chartInstance.destroy();
  }

  chartInstance = new Chart(ctx, {
    type: chartType,
    data: {
      labels: labels,
      datasets: datasets
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        legend: {
          display: true,
          position: 'top',
          labels: {
            color: 'rgba(255, 255, 255, 0.7)',
            font: { size: 10 }
          }
        },
        tooltip: {
          callbacks: {
            label: function(context) {
              const val = context.raw;
              const formatted = suffix === '円' ? '¥' + Math.round(val).toLocaleString() : Math.round(val).toLocaleString() + ' kWh';
              return ' ' + context.dataset.label + ': ' + formatted;
            }
          }
        }
      },
      scales: {
        y: {
          beginAtZero: true,
          grid: {
            color: 'rgba(255, 255, 255, 0.08)'
          },
          ticks: {
            color: 'rgba(255, 255, 255, 0.6)',
            callback: function(value) {
              if (suffix === '円') {
                return (value / 10000).toLocaleString() + '万';
              }
              return value.toLocaleString();
            }
          }
        },
        x: {
          grid: {
            display: false
          },
          ticks: {
            color: 'rgba(255, 255, 255, 0.8)',
            font: {
              size: chartPeriod === 'year' ? 9 : 10
            }
          }
        }
      }
    }
  });
}

// 5.1 動的パターンカード描画関数
function renderPatterns() {
  const container = document.getElementById('patterns-container');
  if (!container) return;
  
  container.innerHTML = '';
  
  // パターンを追加ボタンの制御
  const addBtn = document.getElementById('btn-add-pattern');
  if (addBtn) {
    if (activePatterns.length >= 3) {
      addBtn.classList.add('opacity-50', 'pointer-events-none');
    } else {
      addBtn.classList.remove('opacity-50', 'pointer-events-none');
    }
  }

  activePatterns.forEach((p, idx) => {
    const pEl = document.createElement('div');
    pEl.className = "bg-slate-900/80 border border-slate-800 rounded-xl p-4 space-y-4";
    pEl.dataset.patternId = p.id;
    
    const showSolar = (p.type === 'A' || p.type === 'B' || p.type === 'C');
    const showBattery = (p.type === 'B' || p.type === 'C');
    
    const solarLabel = p.type === 'B' ? '既存太陽光容量' : '太陽光発電容量';
    
    pEl.innerHTML = `
      <div class="flex justify-between items-center border-b border-slate-800 pb-2 gap-2">
        <input type="text" class="input-pattern-name bg-transparent font-bold text-teal-400 text-xs border-b border-transparent hover:border-slate-700 focus:border-teal-500 focus:outline-none py-0.5 px-1 rounded w-full" value="${p.name || `パターン ${idx + 1}`}">
        ${activePatterns.length > 1 ? `
          <button type="button" class="btn-delete-pattern text-red-400 hover:text-red-300 text-[10px] font-semibold px-2 py-1 rounded bg-red-500/10 border border-red-500/20 transition-all shrink-0">削除 (-)</button>
        ` : ''}
      </div>
      
      <!-- パターンタイプ選択 -->
      <div>
        <label class="block text-[10px] font-semibold text-slate-400 uppercase tracking-wider mb-1">導入パターン</label>
        <select class="pattern-type-select w-full bg-slate-800 border border-slate-700 text-white rounded-lg px-2.5 py-1.5 text-xs focus:outline-none focus:ring-1 focus:ring-teal-500">
          <option value="A" ${p.type === 'A' ? 'selected' : ''}>パターンA（太陽光のみ）</option>
          <option value="B" ${p.type === 'B' ? 'selected' : ''}>パターンB（既存太陽光＋蓄電池追加）</option>
          <option value="C" ${p.type === 'C' ? 'selected' : ''}>パターンC（太陽光＋蓄電池同時）</option>
        </select>
      </div>

      <!-- 太陽光発電容量 -->
      <div class="field-solar space-y-1 ${showSolar ? '' : 'hidden'}">
        <div class="flex justify-between">
          <label class="block text-[11px] font-semibold text-slate-400 uppercase tracking-wider">${solarLabel}</label>
          <span class="text-xs text-teal-400 font-mono"><input type="number" class="input-solar w-12 bg-transparent text-right focus:outline-none" value="${p.solarKw}" step="0.1"> kW</span>
        </div>
        <input type="range" class="slider-solar w-full accent-teal-500 h-1 bg-slate-800 rounded-lg appearance-none cursor-pointer" min="0" max="10" value="${p.solarKw}" step="0.1">
      </div>

      <!-- 蓄電池容量 -->
      <div class="field-battery space-y-1 ${showBattery ? '' : 'hidden'}">
        <div class="flex justify-between">
          <label class="block text-[11px] font-semibold text-slate-400 uppercase tracking-wider">蓄電池容量</label>
          <span class="text-xs text-teal-400 font-mono"><input type="number" class="input-battery w-12 bg-transparent text-right focus:outline-none" value="${p.batteryKwh}" step="0.1"> kWh</span>
        </div>
        <input type="range" class="slider-battery w-full accent-teal-500 h-1 bg-slate-800 rounded-lg appearance-none cursor-pointer" min="0" max="15" value="${p.batteryKwh}" step="0.1">
      </div>

      <!-- パターンごとの配置分岐 (売電単価、売電量、SOC) -->
      ${p.type === 'A' ? `
        <!-- 売電単価 & 売電量 (パターンA) -->
        <div class="grid grid-cols-2 gap-2">
          <div>
            <label class="block text-[11px] font-semibold text-slate-400 uppercase tracking-wider mb-1">売電単価</label>
            <div class="relative">
              <input type="number" class="input-export-rate w-full bg-slate-800 border border-slate-700 text-white rounded-lg px-2 py-1 text-xs focus:outline-none focus:ring-1 focus:ring-teal-500 pr-8 text-right font-mono" value="${p.exportRate}" min="0" max="50" step="0.1">
              <span class="absolute right-1 top-1 text-[9px] text-slate-400">円</span>
            </div>
          </div>
          <div>
            <label class="block text-[11px] font-semibold text-slate-400 uppercase tracking-wider mb-1">売電量</label>
            <div class="relative">
              <input type="number" class="input-export-kwh w-full bg-slate-800 border border-slate-700 text-white rounded-lg px-2 py-1 text-xs focus:outline-none focus:ring-1 focus:ring-teal-500 pr-10 text-right font-mono" value="${p.exportKwh}" min="0" step="1">
              <span class="absolute right-1.5 top-1 text-[9px] text-slate-400">kWh</span>
            </div>
          </div>
        </div>
      ` : `
        <!-- SOC (パターンB, C) -->
        <div class="grid grid-cols-2 gap-2">
          <div class="field-soc">
            <label class="block text-[11px] font-semibold text-slate-400 uppercase tracking-wider mb-1">蓄電池 SOC</label>
            <div class="relative">
              <input type="number" class="input-soc w-full bg-slate-800 border border-slate-700 text-white rounded-lg px-2 py-1 text-xs focus:outline-none focus:ring-1 focus:ring-teal-500 pr-5 text-right font-mono" value="${Math.round(p.soc * 100)}" min="0" max="100">
              <span class="absolute right-1 top-1 text-[9px] text-slate-400">%</span>
            </div>
          </div>
          <div></div>
        </div>

        <!-- 売電単価 & 売電量 (パターンB, C) -->
        <div class="grid grid-cols-2 gap-2">
          <div>
            <label class="block text-[11px] font-semibold text-slate-400 uppercase tracking-wider mb-1">売電単価</label>
            <div class="relative">
              <input type="number" class="input-export-rate w-full bg-slate-800 border border-slate-700 text-white rounded-lg px-2 py-1 text-xs focus:outline-none focus:ring-1 focus:ring-teal-500 pr-8 text-right font-mono" value="${p.exportRate}" min="0" max="50" step="0.1">
              <span class="absolute right-1 top-1 text-[9px] text-slate-400">円</span>
            </div>
          </div>
          <div>
            <label class="block text-[11px] font-semibold text-slate-400 uppercase tracking-wider mb-1">売電量</label>
            <div class="relative">
              <input type="number" class="input-export-kwh w-full bg-slate-800 border border-slate-700 text-white rounded-lg px-2 py-1 text-xs focus:outline-none focus:ring-1 focus:ring-teal-500 pr-10 text-right font-mono" value="${p.exportKwh}" min="0" step="1">
              <span class="absolute right-1.5 top-1 text-[9px] text-slate-400">kWh</span>
            </div>
          </div>
        </div>
      `}

      <!-- 計算用詳細パラメータ (1日あたり) -->
      <div class="bg-slate-950/20 border border-slate-850 rounded-lg p-2.5 space-y-2">
        <div class="text-[10px] font-bold text-slate-400 border-b border-slate-800 pb-1">計算用詳細パラメータ (1日あたり)</div>
        <div class="grid grid-cols-3 gap-1.5">
          <div>
            <label class="block text-[9px] text-slate-500 mb-0.5">太陽光発電量(Epv)</label>
            <div class="relative">
              <input type="number" class="input-epv w-full bg-slate-800 border border-slate-700 text-white rounded px-1.5 py-1 text-[10px] text-right font-mono pr-6" value="${p.epv}" min="0" step="0.1">
              <span class="absolute right-1 top-1 text-[8px] text-slate-400">kWh</span>
            </div>
          </div>
          <div>
            <label class="block text-[9px] text-slate-500 mb-0.5">日中消費量(Dday)</label>
            <div class="relative">
              <input type="number" class="input-dday w-full bg-slate-800 border border-slate-700 text-white rounded px-1.5 py-1 text-[10px] text-right font-mono pr-6" value="${p.dday}" min="0" step="0.1">
              <span class="absolute right-1 top-1 text-[8px] text-slate-400">kWh</span>
            </div>
          </div>
          <div>
            <label class="block text-[9px] text-slate-500 mb-0.5">夜間消費量(Dnight)</label>
            <div class="relative">
              <input type="number" class="input-dnight w-full bg-slate-800 border border-slate-700 text-white rounded px-1.5 py-1 text-[10px] text-right font-mono pr-6" value="${p.dnight}" min="0" step="0.1">
              <span class="absolute right-1 top-1 text-[8px] text-slate-400">kWh</span>
            </div>
          </div>
        </div>
      </div>

      <!-- 夜間蓄電オプション (パターンB, Cのみ) -->
      ${(p.type === 'B' || p.type === 'C') ? `
        <div class="bg-slate-950/20 border border-slate-850 rounded-lg p-2.5 space-y-2">
          <div class="flex items-center justify-between">
            <label class="text-[10px] font-bold text-slate-400 flex items-center gap-1 cursor-pointer">
              <input type="checkbox" class="input-enable-night-charge rounded border-slate-700 bg-slate-800 text-teal-500 focus:ring-0" ${p.enableNightCharge ? 'checked' : ''}>
              夜間蓄電を行う (オプション)
            </label>
          </div>
          <div class="field-night-charge ${p.enableNightCharge ? '' : 'hidden'}">
            <div class="flex justify-between items-center">
              <span class="text-[10px] text-slate-500">夜間蓄電量 (Cnight_charge)</span>
              <div class="relative w-24">
                <input type="number" class="input-night-charge w-full bg-slate-800 border border-slate-700 text-white rounded px-1.5 py-1 text-[10px] text-right font-mono pr-8" value="${p.nightChargeKwh}" min="0" step="0.1">
                <span class="absolute right-1.5 top-1 text-[8px] text-slate-400">kWh</span>
              </div>
            </div>
          </div>
        </div>
      ` : ''}

      <!-- 初期投資額 -->
      <div class="field-investment space-y-1">
        <div class="flex justify-between">
          <label class="block text-[11px] font-semibold text-slate-400 uppercase tracking-wider">初期投資額</label>
          <span class="text-xs text-teal-400 font-mono"><input type="text" class="display-investment w-24 bg-transparent text-right focus:outline-none" value="${p.initialInvestment.toLocaleString('ja-JP')}"> 円</span>
        </div>
        <input type="range" class="slider-investment w-full accent-teal-500 h-1 bg-slate-800 rounded-lg appearance-none cursor-pointer" min="0" max="4000000" value="${p.initialInvestment}" step="50000">
        <input type="hidden" class="input-investment" value="${p.initialInvestment}">
      </div>

      <!-- 購入方法 -->
      <div class="field-method space-y-1.5">
        <label class="block text-[11px] font-semibold text-slate-400 uppercase tracking-wider">購入方法</label>
        <div class="grid grid-cols-2 gap-2">
          <button type="button" class="btn-method-cash py-1 px-2 rounded text-xs font-medium border ${p.purchaseMethod === 'cash' ? 'border-teal-500 bg-teal-500/10 text-teal-400' : 'border-slate-800 bg-slate-900 text-slate-400 hover:bg-slate-850 hover:text-slate-350'} transition-all">現金購入</button>
          <button type="button" class="btn-method-loan py-1 px-2 rounded text-xs font-medium border ${p.purchaseMethod === 'loan' ? 'border-teal-500 bg-teal-500/10 text-teal-400' : 'border-slate-800 bg-slate-900 text-slate-400 hover:bg-slate-850 hover:text-slate-350'} transition-all">ローン購入</button>
          <input type="hidden" class="input-method" value="${p.purchaseMethod}">
        </div>
      </div>

      <!-- ローン設定 -->
      <div class="field-loan-settings space-y-2 ${p.purchaseMethod === 'loan' ? '' : 'hidden'} bg-slate-950/30 border border-slate-850 rounded-lg p-2.5">
        <!-- 頭金 -->
        <div class="space-y-1">
          <div class="flex justify-between">
            <label class="block text-[10px] font-semibold text-slate-400 uppercase tracking-wider">頭金</label>
            <span class="text-xs text-teal-400 font-mono"><input type="text" class="display-down-payment w-20 bg-transparent text-right focus:outline-none" value="${p.downPayment.toLocaleString('ja-JP')}"> 円</span>
          </div>
          <input type="range" class="slider-down-payment w-full accent-teal-500 h-1 bg-slate-800 rounded-lg appearance-none cursor-pointer" min="0" max="${p.initialInvestment}" value="${p.downPayment}" step="50000">
          <input type="hidden" class="input-down-payment" value="${p.downPayment}">
        </div>

        <!-- ローン期間 & 金利 -->
        <div class="grid grid-cols-2 gap-2">
          <div>
            <label class="block text-[10px] font-semibold text-slate-400 uppercase tracking-wider mb-0.5">期間</label>
            <div class="flex items-center gap-0.5">
              <div class="relative flex-1">
                <input type="number" class="input-loan-years w-full bg-slate-800 border border-slate-700 text-white rounded px-1 py-0.5 text-[10px] text-right pr-4 font-mono" value="${p.loanYears}" min="0" max="35">
                <span class="absolute right-0.5 top-1 text-[8px] text-slate-400">年</span>
              </div>
              <div class="relative flex-1">
                <input type="number" class="input-loan-months w-full bg-slate-800 border border-slate-700 text-white rounded px-1 py-0.5 text-[10px] text-right pr-4 font-mono" value="${p.loanMonths}" min="0" max="11">
                <span class="absolute right-0.5 top-1 text-[8px] text-slate-400">月</span>
              </div>
            </div>
          </div>
          <div>
            <label class="block text-[10px] font-semibold text-slate-400 uppercase tracking-wider mb-0.5">金利 (年利)</label>
            <div class="relative">
              <input type="number" class="input-loan-interest w-full bg-slate-800 border border-slate-700 text-white rounded px-1.5 py-0.5 text-[10px] text-right pr-4 font-mono" value="${p.loanRate}" step="0.1" min="0" max="10">
              <span class="absolute right-1 top-1 text-[8px] text-slate-400">%</span>
            </div>
          </div>
        </div>
      </div>

      <!-- 保証期間 -->
      <div class="field-warranty">
        <label class="block text-[11px] font-semibold text-slate-400 uppercase tracking-wider mb-1">メーカー保証期間</label>
        <select class="select-warranty w-full bg-slate-800 border border-slate-700 text-white rounded-lg px-2.5 py-1.5 text-xs focus:outline-none focus:ring-1 focus:ring-teal-500">
          <option value="10" ${p.warrantyYears === 10 ? 'selected' : ''}>10 年保証</option>
          <option value="15" ${p.warrantyYears === 15 ? 'selected' : ''}>15 年保証</option>
          <option value="20" ${p.warrantyYears === 20 ? 'selected' : ''}>20 年保証</option>
          <option value="25" ${p.warrantyYears === 25 ? 'selected' : ''}>25 年保証</option>
        </select>
      </div>
    `;

    // イベントバインディング
    const deleteBtn = pEl.querySelector('.btn-delete-pattern');
    if (deleteBtn) {
      deleteBtn.addEventListener('click', () => {
        activePatterns.splice(idx, 1);
        renderPatterns();
        runSimulation();
      });
    }

    const inputName = pEl.querySelector('.input-pattern-name');
    inputName.addEventListener('change', (e) => {
      p.name = e.target.value.trim() || `パターン ${idx + 1}`;
      runSimulation();
    });

    const typeSelect = pEl.querySelector('.pattern-type-select');
    typeSelect.addEventListener('change', (e) => {
      p.type = e.target.value;
      renderPatterns();
      runSimulation();
    });

    const inputSolar = pEl.querySelector('.input-solar');
    const sliderSolar = pEl.querySelector('.slider-solar');
    const updateSolar = (val) => {
      p.solarKw = val;
      inputSolar.value = val;
      sliderSolar.value = val;
      
      // 1日あたりの太陽光発電量 (Epv) を連動 (初期値 4.5kW : 15.0kWh の比率)
      p.epv = Math.round((val * 15.0 / 4.5) * 10) / 10;
      const inputEpv = pEl.querySelector('.input-epv');
      if (inputEpv) {
        inputEpv.value = p.epv;
      }
      
      // 売電量 (exportKwh) を連動 (初期値 4.5kW : 150kWh の比率)
      p.exportKwh = Math.round(val * 150.0 / 4.5);
      const inputExportKwh = pEl.querySelector('.input-export-kwh');
      if (inputExportKwh) {
        inputExportKwh.value = p.exportKwh;
      }
      
      runSimulation();
    };
    inputSolar.addEventListener('change', (e) => {
      updateSolar(parseFloat(e.target.value) || 0);
    });
    sliderSolar.addEventListener('input', (e) => {
      updateSolar(parseFloat(e.target.value) || 0);
    });

    const inputBattery = pEl.querySelector('.input-battery');
    const sliderBattery = pEl.querySelector('.slider-battery');
    if (inputBattery && sliderBattery) {
      inputBattery.addEventListener('change', (e) => {
        p.batteryKwh = parseFloat(e.target.value) || 0;
        sliderBattery.value = p.batteryKwh;
        runSimulation();
      });
      sliderBattery.addEventListener('input', (e) => {
        p.batteryKwh = parseFloat(e.target.value) || 0;
        inputBattery.value = p.batteryKwh;
        runSimulation();
      });
    }

    const inputSoc = pEl.querySelector('.input-soc');
    if (inputSoc) {
      inputSoc.addEventListener('change', (e) => {
        p.soc = (parseFloat(e.target.value) || 0) / 100.0;
        runSimulation();
      });
    }

    const inputExport = pEl.querySelector('.input-export-rate');
    if (inputExport) {
      inputExport.addEventListener('change', (e) => {
        p.exportRate = parseFloat(e.target.value) || 0;
        runSimulation();
      });
    }

    const inputExportKwh = pEl.querySelector('.input-export-kwh');
    if (inputExportKwh) {
      inputExportKwh.addEventListener('change', (e) => {
        p.exportKwh = parseFloat(e.target.value) || 0;
        runSimulation();
      });
    }

    const inputEpv = pEl.querySelector('.input-epv');
    if (inputEpv) {
      inputEpv.addEventListener('change', (e) => {
        p.epv = parseFloat(e.target.value) || 0;
        runSimulation();
      });
    }

    const inputDday = pEl.querySelector('.input-dday');
    if (inputDday) {
      inputDday.addEventListener('change', (e) => {
        p.dday = parseFloat(e.target.value) || 0;
        runSimulation();
      });
    }

    const inputDnight = pEl.querySelector('.input-dnight');
    if (inputDnight) {
      inputDnight.addEventListener('change', (e) => {
        p.dnight = parseFloat(e.target.value) || 0;
        runSimulation();
      });
    }

    const inputEnableNightCharge = pEl.querySelector('.input-enable-night-charge');
    if (inputEnableNightCharge) {
      inputEnableNightCharge.addEventListener('change', (e) => {
        p.enableNightCharge = e.target.checked;
        renderPatterns();
        runSimulation();
      });
    }

    const inputNightCharge = pEl.querySelector('.input-night-charge');
    if (inputNightCharge) {
      inputNightCharge.addEventListener('change', (e) => {
        p.nightChargeKwh = parseFloat(e.target.value) || 0;
        runSimulation();
      });
    }

    const displayInv = pEl.querySelector('.display-investment');
    const sliderInv = pEl.querySelector('.slider-investment');
    const inputInv = pEl.querySelector('.input-investment');
    const sliderDp = pEl.querySelector('.slider-down-payment');
    
    const updateInv = (val) => {
      p.initialInvestment = val;
      inputInv.value = val;
      sliderInv.value = val;
      displayInv.value = val.toLocaleString('ja-JP');
      if (sliderDp) {
        sliderDp.max = val;
        if (p.downPayment > val) {
          p.downPayment = val;
          const displayDp = pEl.querySelector('.display-down-payment');
          const inputDp = pEl.querySelector('.input-down-payment');
          displayDp.value = val.toLocaleString('ja-JP');
          inputDp.value = val;
          sliderDp.value = val;
        }
      }
      runSimulation();
    };

    sliderInv.addEventListener('input', (e) => {
      updateInv(parseInt(e.target.value) || 0);
    });
    displayInv.addEventListener('change', (e) => {
      const cleanVal = parseInt(e.target.value.replace(/,/g, '')) || 0;
      updateInv(cleanVal);
    });

    const btnCash = pEl.querySelector('.btn-method-cash');
    const btnLoan = pEl.querySelector('.btn-method-loan');
    const inputMethod = pEl.querySelector('.input-method');
    const fieldLoan = pEl.querySelector('.field-loan-settings');

    const updateMethod = (method) => {
      p.purchaseMethod = method;
      inputMethod.value = method;
      
      const activeClasses = ['border-teal-500', 'bg-teal-500/10', 'text-teal-400'];
      const inactiveClasses = ['border-slate-800', 'bg-slate-900', 'text-slate-400'];
      
      if (method === 'cash') {
        btnCash.className = btnCash.className.replace(/border-slate-800|bg-slate-900|text-slate-400|hover:bg-slate-850|hover:text-slate-350/g, '').trim();
        btnCash.classList.add(...activeClasses);
        btnLoan.classList.remove(...activeClasses);
        btnLoan.classList.add(...inactiveClasses);
        fieldLoan.classList.add('hidden');
      } else {
        btnLoan.className = btnLoan.className.replace(/border-slate-800|bg-slate-900|text-slate-400|hover:bg-slate-850|hover:text-slate-350/g, '').trim();
        btnLoan.classList.add(...activeClasses);
        btnCash.classList.remove(...activeClasses);
        btnCash.classList.add(...inactiveClasses);
        fieldLoan.classList.remove('hidden');
      }
      runSimulation();
    };

    btnCash.addEventListener('click', () => updateMethod('cash'));
    btnLoan.addEventListener('click', () => updateMethod('loan'));

    const displayDp = pEl.querySelector('.display-down-payment');
    const sliderDpEl = pEl.querySelector('.slider-down-payment');
    const inputDp = pEl.querySelector('.input-down-payment');

    const updateDp = (val) => {
      p.downPayment = val;
      inputDp.value = val;
      if (sliderDpEl) sliderDpEl.value = val;
      displayDp.value = val.toLocaleString('ja-JP');
      runSimulation();
    };

    if (sliderDpEl) {
      sliderDpEl.addEventListener('input', (e) => {
        updateDp(parseInt(e.target.value) || 0);
      });
      displayDp.addEventListener('change', (e) => {
        const cleanVal = parseInt(e.target.value.replace(/,/g, '')) || 0;
        updateDp(cleanVal);
      });
    }

    const inputLoanYears = pEl.querySelector('.input-loan-years');
    const inputLoanMonths = pEl.querySelector('.input-loan-months');
    const inputLoanInterest = pEl.querySelector('.input-loan-interest');

    inputLoanYears.addEventListener('change', (e) => {
      p.loanYears = parseInt(e.target.value) || 0;
      runSimulation();
    });
    inputLoanMonths.addEventListener('change', (e) => {
      p.loanMonths = parseInt(e.target.value) || 0;
      runSimulation();
    });
    inputLoanInterest.addEventListener('change', (e) => {
      p.loanRate = parseFloat(e.target.value) || 0;
      runSimulation();
    });

    const selectWarranty = pEl.querySelector('.select-warranty');
    selectWarranty.addEventListener('change', (e) => {
      p.warrantyYears = parseInt(e.target.value) || 15;
      runSimulation();
    });

    container.appendChild(pEl);
  });
}

// 5.2 動的カード描画関数
function updateCards(p0MonthlyBill, patternFirstYearMonthlyDatas, patternPaybackYears, patternCumulativeCFs) {
  const cardsContainer = document.getElementById('patterns-cards-container');
  if (!cardsContainer) return;

  const totalCards = 1 + activePatterns.length;
  cardsContainer.className = `grid grid-cols-1 md:grid-cols-2 lg:grid-cols-${Math.min(4, totalCards)} gap-4 mt-6`;

  const p0FirstYearBill = p0MonthlyBill * 12;

  let html = `
    <!-- Pattern 0: Baseline -->
    <div class="bg-slate-850/40 p-4 border border-slate-800 rounded-xl flex flex-col justify-between">
      <div>
        <span class="text-xs font-bold text-slate-400">現状 (導入なし)</span>
        <div class="mt-2">
          <span class="block text-[10px] text-slate-500">月額電気料金</span>
          <span id="p0-monthly-bill" class="text-lg font-bold font-mono text-white">${formatYen(p0MonthlyBill)}</span>
        </div>
        <div class="mt-1">
          <span class="block text-[10px] text-slate-500">年間電気料金</span>
          <span id="p0-yearly-bill" class="text-sm font-semibold font-mono text-slate-300">${formatYen(p0FirstYearBill)}</span>
        </div>
      </div>
      <div class="mt-4 pt-2 border-t border-slate-800/80 text-[10px] text-slate-500">
        削減額: 基準値
      </div>
    </div>
  `;

  const textColors = {
    A: 'text-teal-400',
    B: 'text-purple-400',
    C: 'text-amber-400'
  };

  activePatterns.forEach((p, idx) => {
    const firstYearData = patternFirstYearMonthlyDatas[idx];
    if (!firstYearData) return;
    const yearlyBill = firstYearData.yearlyBill;
    const monthlyBill = yearlyBill / 12;
    const monthlySavings = p0MonthlyBill - monthlyBill;
    const payback = patternPaybackYears[idx];
    const lifetimeSavings = patternCumulativeCFs[idx];

    const typeLabel = p.type === 'A' ? '太陽光のみ' : (p.type === 'B' ? '既存太陽光+蓄電池' : '同時導入');
    const colorClass = textColors[p.type] || textColors.A;

    html += `
      <div class="bg-slate-850/40 p-4 border border-slate-800 rounded-xl flex flex-col justify-between">
        <div>
          <span class="text-xs font-bold ${colorClass}">${p.name || `パターン ${idx + 1}`} (${typeLabel})</span>
          <div class="mt-2">
            <span class="block text-[10px] text-slate-500">月額料金 / 削減額</span>
            <span class="text-lg font-bold font-mono text-white">${formatYen(monthlyBill)}</span>
            <span class="block text-[10px] font-semibold text-emerald-400 font-mono">(-${formatYen(monthlySavings)})</span>
          </div>
          <div class="mt-1">
            <span class="block text-[10px] text-slate-500">年間料金</span>
            <span class="text-sm font-semibold font-mono text-slate-300">${formatYen(yearlyBill)}</span>
          </div>
        </div>
        <div class="mt-4 pt-2 border-t border-slate-800/80 space-y-1.5 text-xs">
          <div class="flex justify-between items-center">
            <span class="text-[10px] text-slate-500 font-medium">実質回収年数</span>
            <span class="font-bold ${colorClass} font-mono">${payback ? `${payback} 年` : "40年以上"}</span>
          </div>
          <div class="flex justify-between items-center">
            <span class="text-[10px] text-slate-500 font-medium">40年累計お得額</span>
            <span class="font-bold ${colorClass} font-mono">${formatYen(lifetimeSavings)}</span>
          </div>
        </div>
      </div>
    `;
  });

  cardsContainer.innerHTML = html;
}

// 6. UI同期設定ヘルパー
function setupInputSync(sliderId, inputId, isCurrency = false) {
  const slider = document.getElementById(sliderId);
  const input = document.getElementById(inputId);
  if (!slider || !input) return;

  if (isCurrency) {
    const display = document.getElementById('investment-display');
    
    slider.addEventListener('input', (e) => {
      const val = parseInt(e.target.value) || 0;
      input.value = val;
      display.value = val.toLocaleString('ja-JP');
      // 頭金の最大値を更新
      const dpSlider = document.getElementById('down-payment-slider');
      if (dpSlider) dpSlider.max = val;
      runSimulation();
    });
    
    display.addEventListener('change', (e) => {
      const cleanVal = parseInt(e.target.value.replace(/,/g, '')) || 0;
      slider.value = cleanVal;
      input.value = cleanVal;
      display.value = cleanVal.toLocaleString('ja-JP');
      // 頭金の最大値を更新
      const dpSlider = document.getElementById('down-payment-slider');
      if (dpSlider) dpSlider.max = cleanVal;
      runSimulation();
    });
  } else {
    slider.addEventListener('input', (e) => {
      input.value = e.target.value;
      runSimulation();
    });
    
    input.addEventListener('change', (e) => {
      slider.value = e.target.value;
      runSimulation();
    });
  }
}

// 6.1 トグルボタン状態スタイル切り替え同期ヘルパー
const registerToggle = (btnActiveId, btnInactiveId, stateCallback, activeVal, inactiveVal) => {
  const btnActive = document.getElementById(btnActiveId);
  const btnInactive = document.getElementById(btnInactiveId);
  if (!btnActive || !btnInactive) return;

  const activeClasses = ['bg-teal-500/15', 'text-teal-400'];
  const inactiveClasses = ['text-slate-400', 'hover:text-slate-200'];

  const updateStyle = (selectedVal) => {
    if (selectedVal === activeVal) {
      btnActive.classList.remove(...inactiveClasses);
      btnActive.classList.add(...activeClasses);
      btnInactive.classList.remove(...activeClasses);
      btnInactive.classList.add(...inactiveClasses);
    } else {
      btnInactive.classList.remove(...inactiveClasses);
      btnInactive.classList.add(...activeClasses);
      btnActive.classList.remove(...activeClasses);
      btnActive.classList.add(...inactiveClasses);
    }
  };

  btnActive.addEventListener('click', () => {
    stateCallback(activeVal);
    updateStyle(activeVal);
    runSimulation();
  });

  btnInactive.addEventListener('click', () => {
    stateCallback(inactiveVal);
    updateStyle(inactiveVal);
    runSimulation();
  });
};

// 7. 初期化メイン関数
function initApp() {
  // スライダーと入力欄の同期設定
  setupInputSync('purchase-slider', 'purchase-input');

  // プラン形式切り替えのリスナー
  const btnTiered = document.getElementById('plan-type-tiered');
  const btnTou = document.getElementById('plan-type-tou');
  const planTypeInput = document.getElementById('plan-type-input');
  const tieredContainer = document.getElementById('tiered-inputs-container');
  const touContainer = document.getElementById('tou-inputs-container');
  const purchaseContainer = document.getElementById('purchase-input-container');

  if (btnTiered && btnTou && planTypeInput && tieredContainer && touContainer) {
    const activeClasses = ['border-teal-500', 'bg-teal-500/10', 'text-teal-400'];
    const inactiveClasses = ['border-slate-800', 'bg-slate-900', 'text-slate-400'];

    btnTiered.addEventListener('click', () => {
      planTypeInput.value = 'tiered';
      btnTiered.classList.remove(...inactiveClasses);
      btnTiered.classList.add(...activeClasses);
      btnTou.classList.remove(...activeClasses);
      btnTou.classList.add(...inactiveClasses);
      tieredContainer.classList.remove('hidden');
      touContainer.classList.add('hidden');
      if (purchaseContainer) purchaseContainer.classList.remove('hidden');
      runSimulation();
    });

    btnTou.addEventListener('click', () => {
      planTypeInput.value = 'tou';
      btnTou.classList.remove(...inactiveClasses);
      btnTou.classList.add(...activeClasses);
      btnTiered.classList.remove(...activeClasses);
      btnTiered.classList.add(...inactiveClasses);
      tieredContainer.classList.add('hidden');
      touContainer.classList.remove('hidden');
      if (purchaseContainer) purchaseContainer.classList.add('hidden');
      runSimulation();
    });
  }

  // 契約アンペアの変更リスナー
  const capacitySelect = document.getElementById('capacity-select');
  const basicFeeInput = document.getElementById('basic-fee-input');
  const basicFeeSlider = document.getElementById('basic-fee-slider');

  if (capacitySelect && basicFeeInput && basicFeeSlider) {
    capacitySelect.addEventListener('change', (e) => {
      const val = e.target.value;
      const defaultFee = DEFAULT_BASIC_FEES[val] || 0;
      basicFeeInput.value = defaultFee;
      basicFeeSlider.value = defaultFee;
      runSimulation();
    });
  }

  // 基本料金の数値入力とスライダー同期
  if (basicFeeInput && basicFeeSlider) {
    basicFeeSlider.addEventListener('input', (e) => {
      basicFeeInput.value = e.target.value;
      runSimulation();
    });
    basicFeeInput.addEventListener('change', (e) => {
      let val = parseFloat(e.target.value) || 0;
      val = Math.max(0, Math.min(10000, val));
      basicFeeInput.value = val;
      basicFeeSlider.value = val;
      runSimulation();
    });
  }

  // 各単価・電力量入力へのイベントリスナー設定
  const rateInputs = [
    'rate-tier1', 'rate-tier2', 'rate-tier3',
    'rate-tou-night', 'rate-tou-morning-evening', 'rate-tou-day', 'rate-tou-day-summer',
    'kwh-tou-night', 'kwh-tou-morning-evening', 'kwh-tou-day', 'kwh-tou-day-summer'
  ];
  rateInputs.forEach(id => {
    const el = document.getElementById(id);
    if (el) {
      el.addEventListener('change', runSimulation);
      el.addEventListener('input', runSimulation);
    }
  });

  // 共通のイベントリスナー
  const fuelAdjInput = document.getElementById('fuel-adj-input');
  if (fuelAdjInput) {
    fuelAdjInput.addEventListener('change', runSimulation);
    fuelAdjInput.addEventListener('input', runSimulation);
  }
  
  const levyInput = document.getElementById('renewable-levy-input');
  if (levyInput) {
    levyInput.addEventListener('change', runSimulation);
    levyInput.addEventListener('input', runSimulation);
  }

  // グラフ形式・時間軸・表示指標の切り替えリスナー登録
  registerToggle('btn-chart-bar', 'btn-chart-line', (val) => chartType = val, 'bar', 'line');
  registerToggle('btn-period-year', 'btn-period-month', (val) => chartPeriod = val, 'year', 'month');
  registerToggle('btn-metric-cost', 'btn-metric-kwh', (val) => chartMetric = val, 'cost', 'kwh');

  // 表示範囲（ページャー）ボタンのイベントリスナーおよびスタイル更新
  const updatePagerStyle = (activePage) => {
    const activeClasses = ['bg-teal-500/15', 'text-teal-400'];
    const inactiveClasses = ['text-slate-400', 'hover:text-slate-200'];
    for (let p = 1; p <= 4; p++) {
      const btn = document.getElementById(`btn-pager-${p}`);
      if (!btn) continue;
      if (p === activePage) {
        btn.classList.remove(...inactiveClasses);
        btn.classList.add(...activeClasses);
      } else {
        btn.classList.remove(...activeClasses);
        btn.classList.add(...inactiveClasses);
      }
    }
  };

  for (let p = 1; p <= 4; p++) {
    const btn = document.getElementById(`btn-pager-${p}`);
    if (btn) {
      btn.addEventListener('click', () => {
        chartYearPage = p;
        updatePagerStyle(p);
        runSimulation();
      });
    }
  }
  updatePagerStyle(chartYearPage);

  // 動的パターンの初期化
  activePatterns.push(createDefaultPattern());
  
  const addBtn = document.getElementById('btn-add-pattern');
  if (addBtn) {
    addBtn.addEventListener('click', () => {
      if (activePatterns.length < 3) {
        activePatterns.push(createDefaultPattern());
        renderPatterns();
        runSimulation();
      }
    });
  }

  renderPatterns();
  runSimulation();
}

// 確実に実行するガード
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initApp);
} else {
  initApp();
}
