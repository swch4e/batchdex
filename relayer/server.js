// ============================================================================
//  GIWA BatchDEX — 경량 중계 서버 (relayer / order collector)
//  역할: 이용자가 서명한 주문을 받아 "현재 배치"에 모아두고, 관리자에게 제공.
//        주문 저장은 메모리(in-memory)이며 서버 재시작 시 사라집니다(프로토타입).
// ============================================================================
const express = require("express");
const cors = require("cors");
const { ethers } = require("ethers");

const app = express();
app.use(cors());                 // 정적 호스팅(GitHub Pages) 프론트에서 호출 허용
app.use(express.json());

// ── 설정: 컨트랙트 배포 후 이 값들을 채우세요 ──────────────────────────────
const CONFIG = {
  CHAIN_ID: 91342,                                   // GIWA Sepolia
  SETTLEMENT_ADDRESS: "0xDeE1E66AAcF0B9F9484057bB7F5B34A10B6fB474", // BatchSettlement 주소
  PORT: process.env.PORT || 8787,
};

// EIP-712 도메인/타입 (컨트랙트와 반드시 동일해야 함)
const DOMAIN = () => ({
  name: "GIWA BatchDEX",
  version: "1",
  chainId: CONFIG.CHAIN_ID,
  verifyingContract: CONFIG.SETTLEMENT_ADDRESS,
});
const TYPES = {
  Order: [
    { name: "maker", type: "address" },
    { name: "sellToken", type: "address" },
    { name: "buyToken", type: "address" },
    { name: "sellAmount", type: "uint256" },
    { name: "minBuyAmount", type: "uint256" },
    { name: "nonce", type: "uint256" },
    { name: "deadline", type: "uint256" },
  ],
};

// ── 상태 ────────────────────────────────────────────────────────────────────
let batchSeq = 0;
let currentBatch = { id: 0, openUntil: 0, orders: [] }; // 열려있는 배치
let nextQueue = [];                                      // 윈도우 밖에 들어온 주문 대기열
const history = [];                                      // 정산 완료된 배치 기록

const now = () => Math.floor(Date.now() / 1000);
const isOpen = () => now() < currentBatch.openUntil;

// ── 이용자: 서명 주문 제출 ───────────────────────────────────────────────────
app.post("/orders", (req, res) => {
  try {
    const { order, signature } = req.body || {};
    if (!order || !signature) return res.status(400).json({ ok: false, error: "order/signature 누락" });

    // 서명 검증 (설정 주소가 채워져 있을 때만 엄격 검증)
    if (ethers.isAddress(CONFIG.SETTLEMENT_ADDRESS) && !CONFIG.SETTLEMENT_ADDRESS.includes("YOUR")) {
      const recovered = ethers.verifyTypedData(DOMAIN(), TYPES, order, signature);
      if (recovered.toLowerCase() !== String(order.maker).toLowerCase()) {
        return res.status(400).json({ ok: false, error: "서명자 불일치" });
      }
    }

    const entry = { order, signature, receivedAt: now() };
    const bucket = isOpen() ? currentBatch.orders : nextQueue;

    // 동일 (maker,nonce) 중복 방지
    const dup = bucket.find(e => e.order.maker.toLowerCase() === order.maker.toLowerCase()
                              && String(e.order.nonce) === String(order.nonce));
    if (dup) return res.status(409).json({ ok: false, error: "중복 주문(maker,nonce)" });

    bucket.push(entry);
    return res.json({
      ok: true,
      placedIn: isOpen() ? "currentBatch" : "nextQueue",
      batchId: currentBatch.id,
    });
  } catch (e) {
    return res.status(500).json({ ok: false, error: String(e.message || e) });
  }
});

// ── 관리자: 배치 열기 (윈도우 시작) ─────────────────────────────────────────
app.post("/batch/open", (req, res) => {
  let seconds = Number((req.body || {}).seconds);
  if (!Number.isFinite(seconds)) seconds = 15;
  seconds = Math.max(1, Math.min(30, Math.round(seconds))); // 1~30초 제한

  batchSeq += 1;
  currentBatch = { id: batchSeq, openUntil: now() + seconds, orders: [] };
  // 대기열에 있던 주문을 새 배치로 흡수
  currentBatch.orders.push(...nextQueue);
  nextQueue = [];

  return res.json({ ok: true, batchId: currentBatch.id, seconds, openUntil: currentBatch.openUntil });
});

// ── 관리자/이용자: 현재 배치 조회 ───────────────────────────────────────────
app.get("/batch", (_req, res) => {
  return res.json({
    ok: true,
    batchId: currentBatch.id,
    open: isOpen(),
    remainingMs: Math.max(0, (currentBatch.openUntil - now()) * 1000),
    orders: currentBatch.orders,
    queued: nextQueue.length,
    settlement: CONFIG.SETTLEMENT_ADDRESS,
    chainId: CONFIG.CHAIN_ID,
  });
});

// ── 관리자: 정산 완료 후 배치 비우기 ────────────────────────────────────────
app.post("/batch/settle", (req, res) => {
  const txHash = (req.body || {}).txHash || null;
  history.unshift({ id: currentBatch.id, count: currentBatch.orders.length, txHash, at: now() });
  currentBatch = { id: currentBatch.id, openUntil: 0, orders: [] }; // 닫고 비움
  return res.json({ ok: true, history: history.slice(0, 20) });
});

app.get("/health", (_req, res) => res.json({ ok: true, open: isOpen(), batchId: currentBatch.id }));

app.listen(CONFIG.PORT, () => {
  console.log(`GIWA BatchDEX relayer listening on http://localhost:${CONFIG.PORT}`);
  console.log(`settlement=${CONFIG.SETTLEMENT_ADDRESS} chainId=${CONFIG.CHAIN_ID}`);
});
