import './style.css';
import Chart from 'chart.js/auto';

// 1. 電力プランマスタデータ (モックデータ)
const MASTER_PLANS = {
  "tepco-juryo": {
    name: "東京電力 - 従量電灯B",
    type: "tiered",
    basicFees: {
      "40": 1144.00,
      "50": 1430.00,
      "60": 1716.00,
      "6k": 1716.00,
      "10k": 2860.00
    },
    tiers: [
      { limit: 120, rate: 30.00 },
      { limit: 300, rate: 36.60 },
      { limit: Infinity, rate: 40.69 }
    ]
  },
  "tepco-smart": {
    name: "東京電力 - スマートライフ",
    type: "smart",
    basicFees: {
      "40": 1200.00,
      "50": 1200.00,
      "60": 1200.00,
      "6k": 1700.00,
      "10k": 2800.00
    },
    // スマートライフプランの平均単価（昼夜加重平均の簡略化）
    averageRate: 33.45
  }
};

let chartInstance = null;

// 2. 電気基本＆従量料金の計算関数
function calculateBaseBill(kwh, planId, capacity) {
  const plan = MASTER_PLANS[planId];
  if (!plan) return { basicFee: 0, energyCharge: 0 };
  
  let basicFee = plan.basicFees[capacity] || 0;
  let energyCharge = 0;
  
  if (plan.type === "tiered") {
    let remainingKwh = kwh;
    let prevLimit = 0;
    for (const tier of plan.tiers) {
      let tierKwh = Math.min(remainingKwh, tier.limit - prevLimit);
      energyCharge += tierKwh * tier.rate;
      remainingKwh -= tierKwh;
      prevLimit = tier.limit;
      if (remainingKwh <= 0) break;
    }
  } else {
    energyCharge = kwh * plan.averageRate;
  }
  
  return { basicFee, energyCharge };
}

// 3. 通貨フォーマットヘルパー
function formatYen(val) {
  return "¥" + Math.round(val).toLocaleString('ja-JP');
}

// 4. シミュレーションメイン処理
function runSimulation() {
  // 入力値の取得
  const planId = document.getElementById('plan-select').value;
  const capacity = document.getElementById('capacity-select').value;
  
  const monthlyPurchase = parseFloat(document.getElementById('purchase-input').value) || 0;
  const solarKw = parseFloat(document.getElementById('solar-input').value) || 0;
  const batteryKwh = parseFloat(document.getElementById('battery-input').value) || 0;
  const soc = (parseFloat(document.getElementById('soc-input').value) || 0) / 100.0;
  const exportRate = parseFloat(document.getElementById('export-rate-input').value) || 0;
  const fuelAdj = parseFloat(document.getElementById('fuel-adj-input').value) || 0;
  const renewableLevy = parseFloat(document.getElementById('renewable-levy-input').value) || 0;
  const initialInvestment = parseFloat(document.getElementById('investment-input').value) || 0;

  const levyAndAdj = fuelAdj + renewableLevy;

  // ----------------------------------------------------
  // パターン0: 現状（機器導入なし）
  // ----------------------------------------------------
  const p0Base = calculateBaseBill(monthlyPurchase, planId, capacity);
  const p0MonthlyBill = p0Base.basicFee + p0Base.energyCharge + (levyAndAdj * monthlyPurchase);
  const p0YearlyBill = p0MonthlyBill * 12;

  // ----------------------------------------------------
  // パターンA: 太陽光のみ導入
  // ----------------------------------------------------
  // 太陽光の月間平均発電量 (kW数 × 100kWhを基準係数とする)
  const solarGenKwh = solarKw * 100;
  // 自家消費比率は仕様より30%
  const pASelfConsumed = Math.min(monthlyPurchase, solarGenKwh * 0.3);
  const pAExported = Math.max(0, solarGenKwh - pASelfConsumed);
  const pANewPurchase = Math.max(0, monthlyPurchase - pASelfConsumed);
  
  const pABase = calculateBaseBill(pANewPurchase, planId, capacity);
  const pABillRaw = pABase.basicFee + pABase.energyCharge + (levyAndAdj * pANewPurchase);
  const pAExportIncome = pAExported * exportRate;
  
  const pAMonthlyBill = pABillRaw - pAExportIncome;
  const pAYearlyBill = pAMonthlyBill * 12;
  const pAMonthlySavings = p0MonthlyBill - pAMonthlyBill;
  const pAYearlySavings = pAMonthlySavings * 12;
  
  const pAPaybackYears = (pAYearlySavings > 0 && initialInvestment > 0)
    ? (initialInvestment / pAYearlySavings).toFixed(1) + " 年"
    : "--";

  // ----------------------------------------------------
  // パターンB: 既存太陽光 ＋ 蓄電池追加
  // ----------------------------------------------------
  // 太陽光の自家消費比率は70%に向上（蓄電池連携のため）
  const pBSelfConsumedSolar = Math.min(monthlyPurchase, solarGenKwh * 0.7);
  // 蓄電池の夜間放電による削減分 = 蓄電池容量 × SOC × 30日
  const pBSelfConsumedBattery = Math.min(monthlyPurchase - pBSelfConsumedSolar, batteryKwh * soc * 30);
  const pBSelfConsumedTotal = pBSelfConsumedSolar + pBSelfConsumedBattery;
  const pBExported = Math.max(0, solarGenKwh - pBSelfConsumedSolar);
  const pBNewPurchase = Math.max(0, monthlyPurchase - pBSelfConsumedTotal);

  const pBBase = calculateBaseBill(pBNewPurchase, planId, capacity);
  const pBBillRaw = pBBase.basicFee + pBBase.energyCharge + (levyAndAdj * pBNewPurchase);
  const pBExportIncome = pBExported * exportRate;

  const pBMonthlyBill = pBBillRaw - pBExportIncome;
  const pBYearlyBill = pBMonthlyBill * 12;
  const pBMonthlySavings = p0MonthlyBill - pBMonthlyBill;
  const pBYearlySavings = pBMonthlySavings * 12;
  
  // パターンBの投資回収年数 (初期投資額は蓄電池のみの導入費用)
  const pBPaybackYears = (pBYearlySavings > 0 && initialInvestment > 0)
    ? (initialInvestment / pBYearlySavings).toFixed(1) + " 年"
    : "--";

  // ----------------------------------------------------
  // パターンC: 太陽光 ＋ 蓄電池同時導入
  // ----------------------------------------------------
  // パターンBと同様の削減ロジックを使用
  const pCSelfConsumedSolar = pBSelfConsumedSolar;
  const pCSelfConsumedBattery = pBSelfConsumedBattery;
  const pCSelfConsumedTotal = pCSelfConsumedSolar + pCSelfConsumedBattery;
  const pCExported = pBExported;
  const pCNewPurchase = pBNewPurchase;

  const pCBase = calculateBaseBill(pCNewPurchase, planId, capacity);
  const pCBillRaw = pCBase.basicFee + pCBase.energyCharge + (levyAndAdj * pCNewPurchase);
  const pCExportIncome = pCExported * exportRate;

  const pCMonthlyBill = pCBillRaw - pCExportIncome;
  const pCYearlyBill = pCMonthlyBill * 12;
  const pCMonthlySavings = p0MonthlyBill - pCMonthlyBill;
  const pCYearlySavings = pCMonthlySavings * 12;
  
  // パターンCの投資回収年数 (太陽光+蓄電池同時導入の初期投資額全体)
  const pCPaybackYears = (pCYearlySavings > 0 && initialInvestment > 0)
    ? (initialInvestment / pCYearlySavings).toFixed(1) + " 年"
    : "--";

  // ----------------------------------------------------
  // UIの書き換え
  // ----------------------------------------------------
  // パターン0
  document.getElementById('p0-monthly-bill').textContent = formatYen(p0MonthlyBill);
  document.getElementById('p0-yearly-bill').textContent = formatYen(p0YearlyBill);

  // パターンA
  document.getElementById('pA-monthly-bill').textContent = formatYen(pAMonthlyBill);
  document.getElementById('pA-monthly-savings').textContent = `(-${formatYen(pAMonthlySavings)})`;
  document.getElementById('pA-yearly-bill').textContent = formatYen(pAYearlyBill);
  document.getElementById('pA-payback').textContent = pAPaybackYears;

  // パターンB
  document.getElementById('pB-monthly-bill').textContent = formatYen(pBMonthlyBill);
  document.getElementById('pB-monthly-savings').textContent = `(-${formatYen(pBMonthlySavings)})`;
  document.getElementById('pB-yearly-bill').textContent = formatYen(pBYearlyBill);
  document.getElementById('pB-payback').textContent = pBPaybackYears;

  // パターンC
  document.getElementById('pC-monthly-bill').textContent = formatYen(pCMonthlyBill);
  document.getElementById('pC-monthly-savings').textContent = `(-${formatYen(pCMonthlySavings)})`;
  document.getElementById('pC-yearly-bill').textContent = formatYen(pCYearlyBill);
  document.getElementById('pC-payback').textContent = pCPaybackYears;

  // ----------------------------------------------------
  // グラフの更新
  // ----------------------------------------------------
  updateChart(p0YearlyBill, pAYearlyBill, pBYearlyBill, pCYearlyBill);
}

// 5. Chart.js 描画関数
function updateChart(p0Year, pAYear, pBYear, pCYear) {
  const ctx = document.getElementById('myChart');
  if (!ctx) return;

  const dataValues = [p0Year, pAYear, pBYear, pCYear];

  if (chartInstance) {
    chartInstance.data.datasets[0].data = dataValues;
    chartInstance.update();
  } else {
    chartInstance = new Chart(ctx, {
      type: 'bar',
      data: {
        labels: [
          '現状 (導入なし)',
          'パターンA (太陽光のみ)',
          'パターンB (既存太陽光+蓄電池)',
          'パターンC (同時導入)'
        ],
        datasets: [{
          label: '年間予測電気料金 (円)',
          data: dataValues,
          backgroundColor: [
            'rgba(148, 163, 184, 0.65)',  // Slate (現状)
            'rgba(20, 184, 166, 0.75)',   // Teal (パターンA)
            'rgba(168, 85, 247, 0.75)',   // Purple (パターンB)
            'rgba(245, 158, 11, 0.75)'     // Amber (パターンC)
          ],
          borderColor: [
            'rgb(148, 163, 184)',
            'rgb(20, 184, 166)',
            'rgb(168, 85, 247)',
            'rgb(245, 158, 11)'
          ],
          borderWidth: 1.5,
          borderRadius: 8
        }]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: {
            display: false // ラベルがすでにあるため凡例は非表示
          },
          tooltip: {
            callbacks: {
              label: function(context) {
                return ' ' + context.dataset.label + ': ' + formatYen(context.raw);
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
                return (value / 10000).toLocaleString() + '万';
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
                size: 11
              }
            }
          }
        }
      }
    });
  }
}

// 6. UI同期設定ヘルパー
function setupInputSync(sliderId, inputId, isCurrency = false) {
  const slider = document.getElementById(sliderId);
  const input = document.getElementById(inputId);
  if (!slider || !input) return;

  if (isCurrency) {
    // 初期表示のフォーマット
    const display = document.getElementById('investment-display');
    
    slider.addEventListener('input', (e) => {
      const val = parseInt(e.target.value) || 0;
      input.value = val;
      display.value = val.toLocaleString('ja-JP');
      runSimulation();
    });
    
    display.addEventListener('change', (e) => {
      // カンマ等を除去して数値化
      const cleanVal = parseInt(e.target.value.replace(/,/g, '')) || 0;
      slider.value = cleanVal;
      input.value = cleanVal;
      display.value = cleanVal.toLocaleString('ja-JP');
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

// 7. 初期化処理
document.addEventListener('DOMContentLoaded', () => {
  // スライダーと入力欄の同期設定
  setupInputSync('purchase-slider', 'purchase-input');
  setupInputSync('solar-slider', 'solar-input');
  setupInputSync('battery-slider', 'battery-input');
  setupInputSync('investment-slider', 'investment-input', true);

  // 他の単体の入力項目の変更イベント
  document.getElementById('plan-select').addEventListener('change', runSimulation);
  document.getElementById('capacity-select').addEventListener('change', runSimulation);
  document.getElementById('soc-input').addEventListener('change', runSimulation);
  document.getElementById('export-rate-input').addEventListener('change', runSimulation);
  document.getElementById('fuel-adj-input').addEventListener('change', runSimulation);
  document.getElementById('renewable-levy-input').addEventListener('change', runSimulation);

  // 初期シミュレーション実行
  runSimulation();
});
