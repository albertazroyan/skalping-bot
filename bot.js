// bot.js — Testnet-ready improved DCA long bot (Node.js)
// npm: axios ws dotenv
// Usage: set .env, then `node bot.js`
// WARNING: Test thoroughly on testnet before mainnet.

const axios = require('axios');
const crypto = require('crypto');
const WebSocket = require('ws');
const fs = require('fs');
require('dotenv').config();

const API_KEY = process.env.BINANCE_API_KEY;
const API_SECRET = process.env.BINANCE_API_SECRET;

let REST_BASE = process.env.REST_BASE || 'https://testnet.binancefuture.com';
let WS_BASE = process.env.WS_BASE || 'wss://fstream.binancefuture.com/ws';

const SYMBOL = (process.env.SYMBOL || 'ETHUSDT').toUpperCase();
const LEVERAGE = parseInt(process.env.LEVERAGE || '4', 10);
const ACCOUNT_BALANCE_EST = parseFloat(process.env.ACCOUNT_BALANCE_EST || '1000');
const POSITION_SIZE_USD = parseFloat(process.env.POSITION_SIZE_USD || '50');
const MAX_TOTAL_OPEN_PCT = parseFloat(process.env.MAX_TOTAL_OPEN_PCT || '0.20');
const DCA_STEP_PCT = parseFloat(process.env.DCA_STEP_PCT || '5');
const TAKE_PROFIT_PCT = parseFloat(process.env.TAKE_PROFIT_PCT || '2');
const MAX_DCA_LEVELS = parseInt(process.env.MAX_DCA_LEVELS || '6', 10);
const POLL_INTERVAL_MS = parseInt(process.env.POLL_INTERVAL_MS || '1000', 10);

const ORDER_TYPE = 'MARKET';
const POSITIONS_FILE = './positions.json';

let lastMarkPrice = null;
let positions = []; // {price, sizeUSD, qty}
let avgEntryPrice = null;
let totalOpenUSD = 0;

// Exchange constraints (filled after /exchangeInfo)
let stepSize = 0.000001;
let minQty = 0.000001;
let tickSize = 0.01;

// ---------------- Persistent functions ----------------
function savePositions() {
  const data = { positions, avgEntryPrice, totalOpenUSD };
  fs.writeFileSync(POSITIONS_FILE, JSON.stringify(data, null, 2));
}

function loadPositions() {
  if (!fs.existsSync(POSITIONS_FILE)) return;
  try {
    const data = JSON.parse(fs.readFileSync(POSITIONS_FILE));
    positions = data.positions || [];
    avgEntryPrice = data.avgEntryPrice || null;
    totalOpenUSD = data.totalOpenUSD || 0;
    console.log('Loaded positions from file:', positions, 'avgEntryPrice:', avgEntryPrice);
  } catch(e) {
    console.warn('Failed to load positions:', e);
  }
}

// ---------------- Binance API functions ----------------
function signQuery(queryString) {
  return crypto.createHmac('sha256', API_SECRET).update(queryString).digest('hex');
}

async function publicGet(path, params = {}) {
  const url = `${REST_BASE}${path}${Object.keys(params).length ? '?' + new URLSearchParams(params).toString() : ''}`;
  const res = await axios.get(url);
  return res.data;
}

async function requestFutures(path, method = 'GET', data = {}) {
  const ts = Date.now();
  let queryParams = new URLSearchParams({ ...data, timestamp: ts });
  const signature = signQuery(queryParams.toString());
  
  let url, requestData;
  if (method === 'GET') {
    url = `${REST_BASE}${path}?${queryParams.toString()}&signature=${signature}`;
  } else {
    url = `${REST_BASE}${path}`;
    requestData = new URLSearchParams({ ...data, timestamp: ts, signature });
  }
  
  const config = {
    method,
    url,
    headers: { 'X-MBX-APIKEY': API_KEY, 'Content-Type': 'application/x-www-form-urlencoded' },
    timeout: 15000
  };
  if (method === 'POST') config.data = requestData;

  try {
    const response = await axios(config);
    return response.data;
  } catch (error) {
    console.error('API Error:', error.response?.data || error.message);
    throw error;
  }
}

function sleep(ms){ return new Promise(r=>setTimeout(r, ms)); }

async function setLeverage(symbol, leverage) {
  return requestFutures('/fapi/v1/leverage', 'POST', { symbol, leverage });
}

async function getBalance() {
  return requestFutures('/fapi/v2/balance', 'GET', {});
}

async function placeMarketOrder(symbol, side, quantity) {
  return requestFutures('/fapi/v1/order', 'POST', {
    symbol, side, type: ORDER_TYPE, quantity: quantity.toString(), newOrderRespType: 'FULL'
  });
}

async function getMarkPrice(symbol) {
  const d = await publicGet('/fapi/v1/premiumIndex', { symbol });
  return parseFloat(d.markPrice);
}

async function fetchExchangeInfo(symbol) {
  const res = await publicGet('/fapi/v1/exchangeInfo', {});
  const s = res.symbols.find(x => x.symbol === symbol);
  if (!s) throw new Error('Symbol not found in exchangeInfo');

  const lot = s.filters.find(f => f.filterType === 'LOT_SIZE');
  const price = s.filters.find(f => f.filterType === 'PRICE_FILTER');
  if (lot) { stepSize = parseFloat(lot.stepSize); minQty = parseFloat(lot.minQty); }
  if (price) { tickSize = parseFloat(price.tickSize); }
  console.log('Exchange constraints:', { stepSize, minQty, tickSize });
}

// ---------------- Utility functions ----------------
function roundQty(q) {
  return Math.max(minQty, Math.floor(q / stepSize) * stepSize);
}

function usdToQty(sizeUSD, markPrice) {
  return roundQty(parseFloat((sizeUSD / markPrice).toFixed(8)));
}

function computeAvgEntry() {
  if (positions.length === 0) return null;
  const totalUsd = positions.reduce((s,p)=>s+p.sizeUSD,0);
  const weighted = positions.reduce((s,p)=>s + p.sizeUSD * p.price,0);
  return weighted / totalUsd;
}

function computeUnrealizedPCT(currentPrice) {
  if (!avgEntryPrice) return null;
  return ((currentPrice - avgEntryPrice) / avgEntryPrice) * 100;
}

async function fetchAvailableBalanceUSD() {
  try {
    const bal = await getBalance();
    const usdt = bal.find(b => b.asset === 'USDT');
    if (!usdt) return ACCOUNT_BALANCE_EST;
    const wallet = parseFloat(usdt.balance || usdt.availableBalance || usdt.withdrawAvailable || 0);
    return wallet > 0 ? wallet : ACCOUNT_BALANCE_EST;
  } catch (e) {
    console.warn('fetch balance failed, using estimate', e.message || e);
    return ACCOUNT_BALANCE_EST;
  }
}

// ---------------- Trading functions ----------------
async function openLong(sizeUSD) {
  const balanceUSD = await fetchAvailableBalanceUSD();
  const maxAllowedUSD = balanceUSD * MAX_TOTAL_OPEN_PCT;
  if (totalOpenUSD + sizeUSD > maxAllowedUSD) { console.log('Skipping openLong: max exposure'); return null; }

  const price = lastMarkPrice || await getMarkPrice(SYMBOL);
  const qty = usdToQty(sizeUSD, price);
  if (qty < minQty) { console.log('Quantity too small, skip'); return null; }

  try {
    console.log(`ORDER -> BUY ${qty} ${SYMBOL} (~$${sizeUSD} @ ${price})`);
    const res = await placeMarketOrder(SYMBOL, 'BUY', qty);
    positions.push({ price, sizeUSD, qty });
    totalOpenUSD += sizeUSD;
    avgEntryPrice = computeAvgEntry();
    savePositions(); // <-- save after every change
    console.log(`Opened new long at ${price}. Avg entry: ${avgEntryPrice}. totalOpenUSD: ${totalOpenUSD}`);
    return res;
  } catch (e) { console.error('openLong error', e.response?.data || e.message || e); return null; }
}

async function closeAllPositions() {
  if (positions.length === 0) return;
  const currentPrice = lastMarkPrice || await getMarkPrice(SYMBOL);
  const totalQty = positions.reduce((s,p)=>s+p.qty,0);

  try {
    console.log(`CLOSING -> SELL ${totalQty} ${SYMBOL} (~${currentPrice})`);
    await placeMarketOrder(SYMBOL, 'SELL', totalQty);
    const pct = computeUnrealizedPCT(currentPrice);
    console.log(`Closed all. Cycle P&L ≈ ${pct?.toFixed(3)}%`);
  } catch (e) { console.error('closeAllPositions err', e.response?.data || e.message || e); }
  finally {
    positions = []; avgEntryPrice = null; totalOpenUSD = 0;
    savePositions(); // <-- update file after closing
  }
}

// ---------------- WebSocket ----------------
function startMarkPriceWS(symbol) {
  const stream = `${symbol.toLowerCase()}@markPrice`;
  const ws = new WebSocket(`${WS_BASE}/${stream}`);
  ws.on('open', ()=>console.log('WS open', stream));
  ws.on('message', msg=>{
    try {
      const d = JSON.parse(msg.toString());
      lastMarkPrice = parseFloat(d.p || d.markPrice || d.price);
      console.log('lastMarkPrice', lastMarkPrice);
    } catch(e){}
  });
  ws.on('close', ()=>{ console.log('WS closed, reconnecting'); setTimeout(()=>startMarkPriceWS(symbol),1000); });
  ws.on('error', e=>{ console.error('WS err', e.message||e); ws.close(); });
  return ws;
}

// ---------------- Main ----------------
async function main() {
  console.log('Starting testnet-ready DCA long bot', SYMBOL);

  loadPositions(); // <-- load previous positions

  await fetchExchangeInfo(SYMBOL);
  try {
    await setLeverage(SYMBOL, LEVERAGE);
    console.log('Leverage set:', LEVERAGE);
  } catch (e){ console.warn('Could not set leverage', e.response?.data || e.message || e); }

  startMarkPriceWS(SYMBOL);

  while(true){
    try {
      if (!lastMarkPrice) lastMarkPrice = await getMarkPrice(SYMBOL);

      if (positions.length === 0) {
        await openLong(POSITION_SIZE_USD);
      } else {
        const lastEntry = positions[positions.length - 1];
        const dropPct = ((lastEntry.price - lastMarkPrice) / lastEntry.price) * 100;
        if (dropPct >= DCA_STEP_PCT && positions.length < MAX_DCA_LEVELS) {
          await openLong(POSITION_SIZE_USD);
        }

        const profitPct = computeUnrealizedPCT(lastMarkPrice);
        if (profitPct !== null && profitPct >= TAKE_PROFIT_PCT) {
          console.log(`Take profit reached ${profitPct.toFixed(3)}% >= ${TAKE_PROFIT_PCT}%`);
          await closeAllPositions();
          await sleep(1500);
        }
      }

      const balance = await fetchAvailableBalanceUSD();
      if (totalOpenUSD > balance * MAX_TOTAL_OPEN_PCT) {
        console.log('Exposure exceeded -> closing all');
        await closeAllPositions();
      }

      // Preserve positions on every loop
      savePositions();

    } catch (e) {
      console.error('Loop error', e.response?.data || e.message || e);
    }
    await sleep(POLL_INTERVAL_MS);
  }
}

main().catch(e=>{ console.error('Fatal', e); process.exit(1); });
