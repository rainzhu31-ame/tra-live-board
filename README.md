# 台鐵即時看板（公開版）

輸入車站，看台鐵下一班車還有幾分鐘到，含即時誤點。全台 241 個營運中車站（含簡易站、招呼站與支線）都可以查。

- **最愛車站**：每位訪客的最愛存在自己裝置的瀏覽器（localStorage），每次打開都置頂顯示，互不干擾、不用登入；換裝置或清除瀏覽器資料後需重新釘選。
- **倒數與更新**：倒數每秒跳動，看板約每 30 秒自動更新。

## 架構（全部免費）

```
瀏覽器 ── GitHub Pages（index.html，靜態頁面）
   │
   └── fetch ──> Cloudflare Worker 代理（worker.js）
                    │  ~30 秒快取、CORS 只允許本站與 localhost
                    ├──> formosa-mcp（大站即時看板）
                    └──> opendata-mcp（小站即時看板，備援）
                              │
                              └── 交通部 TDX 平臺（資料來源）
```

為什麼需要代理：上游免費服務沒有開放瀏覽器跨站呼叫（無 CORS），GitHub Pages 又只有靜態檔案、沒有後端，所以用一個免費 Cloudflare Worker 轉一手，順便快取保護共用額度。

## 檔案

| 檔案 | 用途 |
|---|---|
| `index.html` | GitHub Pages 前端（單檔，含 241 站清單與搜尋） |
| `worker.js` | Cloudflare Worker API：`GET /api/board?station=鳳鳴` |
| `deploy_worker.py` | 部署 Worker（token 由 Muse 安全保管，不在此 repo） |

API 回傳：`{station, mode: live|scheduled|none|busy, trains:[{trainNo,type,destination,scheduledArrival,scheduledDeparture,delayMinutes,estimatedArrival}], dataUpdatedAt, notice}`。
額度忙碌時回 `busy` 或表訂時間（`scheduled`），不會假造班次。

## 發布到 GitHub Pages

1. 在 GitHub 建立公開 repo `tra-live-board`（免費方案 Pages 需要公開 repo）。
2. 把這個資料夾 push 上去（`main` 分支）。
3. Repo → Settings → Pages → Source 選 `Deploy from a branch`，分支 `main`、資料夾 `/ (root)`，儲存。
4. 約一分鐘後網站會在 `https://rainzhu31-ame.github.io/tra-live-board/` 上線。

前端呼叫的 API 位址在 `index.html` 開頭的 `API_BASE` 常數，預設指向已部署的 Worker：
`https://tra-live-board-api.rainzhu.workers.dev`

重新部署 Worker：`python3 deploy_worker.py`

## 資料來源與額度

資料介接「交通部TDX平臺」，經兩個公開免費服務取得（formosa-mcp、opendata-mcp），使用的是它們作者的共用免費額度。尖峰時額度可能暫時用完，頁面會顯示「即時資料忙碌中」或表定時間並自動重試。實際搭車請以車站現場公告為準。

車站清單來源：維基百科「臺灣軌道運輸車站列表」（2026-12-19 版），排除號誌站與無定期客運的舊山線，共 241 站。
