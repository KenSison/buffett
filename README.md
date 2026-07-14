# 太陽光・蓄電池導入シミュレーター (ilbis)

iPadを用いた対面商談において、太陽光パネルや蓄電池の導入による電気代削減効果と投資回収年数を可視化し、顧客の意思決定を支援するフロントエンド完結型のシミュレーションアプリケーションです。

---

## 本番環境 URL
- Main: [https://electricity-simulator.web.app](https://electricity-simulator.web.app)
- Sub: [https://electricity-simulator.firebaseapp.com](https://electricity-simulator.firebaseapp.com)

---

## アプリケーション概要

### 主な機能
- **リアルタイムシミュレーション:** iPad商談に最適化された操作性で、スライダーを動かすとグラフや数値カードが瞬時に更新されます。
- **動的な複数パターン比較:** 「現状（機器なし）」に加えて、以下のパターンを最大3つまで自由に追加・比較・変更可能です。
  - パターンA：太陽光パネルのみ導入
  - パターンB：蓄電池を追加導入
  - パターンC：太陽光パネル＋蓄電池を導入
- **詳細な長期収支・キャッシュフロー計算:**
  - 40年間の長期的な推移（経年劣化、機器交換費用、金利等を加味）
  - 季節変動モデルを反映した月別の電力量按分
  - ローン返済（元利均等返済）と現金支払いの選択
- **ビジュアル表示:** Chart.jsを使用した年単位（最長40年）および月単位（12ヶ月）のグラフ表示（電気代と使用量の切り替えに対応）。

---

## 技術スタック
- **フロントエンド:** HTML5 / CSS3 / Vanilla JavaScript / Tailwind CSS v3
- **ビルドツール:** Vite v5 / PostCSS / Autoprefixer
- **ライブラリ:** Chart.js v4
- **インフラ/ホスティング:** Firebase Hosting

---

## ローカル開発方法

### 1. 依存パッケージのインストール
リポジトリのルートディレクトリで以下のコマンドを実行します。
```bash
npm install
```

### 2. 開発サーバーの起動
ローカル開発サーバーを起動します。
```bash
npm run dev
```
起動後、ブラウザで [http://localhost:5173](http://localhost:5173) にアクセスしてください。

### 3. マスタデータの更新（オプション）
スプレッドシート等からマスタデータをローカルに同期させる場合は、以下のスクリプトを実行します。
```bash
npm run fetch-master
```

---

## デプロイ方法

本アプリケーションは Firebase Hosting を利用して配信します。

### 1. Firebase へのログイン
事前に Firebase CLI でアカウントの認証を行います。
```bash
npx firebase login
```

### 2. ビルドおよびデプロイの実行
以下のコマンドを実行すると、マスタデータの取得、Vite による本番ビルド、および Firebase Hosting へのデプロイが自動で行われます。
```bash
npm run deploy
```
※デプロイコマンドの実態は `npm run build && firebase deploy` です。
