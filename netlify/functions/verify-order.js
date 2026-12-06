// Afdian payment verification for the twelve-kei test (Netlify Function).
// No secrets live in this file. The Afdian user_id / API token are read only
// from environment variables (AFDIAN_USER_ID, AFDIAN_TOKEN) set in the
// Netlify dashboard. They are never logged and never returned to the client.
//
// Flow (v1, polling only — no Webhook):
//   frontend POSTs { custom_order_id }  (one id per test result, generated
//   on the pay screen and passed to Afdian via the order/create URL)
//   -> this function signs a query-order call to Afdian OpenAPI
//   -> looks for a paid order (status === 2) with that exact
//      custom_order_id, the configured plan_id, and total_amount >= 1.00
//   -> returns { paid: true, ... } only on an exact match.
//
// Fallback (v2): frontend POSTs { out_trade_no } — the Afdian order
// number (pure digits) the payer copies from the payment success page
// or their Afdian account. Afdian's creator dashboard does not show
// custom_order_id for selling-type orders, and the custom id can be
// lost when the payment app closes the test page, so the Afdian order
// number is the reliable key. The same plan/status/amount checks apply.
//
// Afdian OpenAPI (docs: https://www.ankio.net/research/learning/aifadian-api-organization):
//   POST https://afdian.com/api/open/query-order
//   body: { user_id, params (JSON string), ts (seconds), sign }
//   sign = md5(token + "params" + params + "ts" + ts + "user_id" + user_id)
//   (no separators; the token participates in the signature only, it is
//   never sent in the body)
//   query-order params: {"page":1} or {"out_trade_no":"..."}, per_page 1-100,
//   list is in descending creation-time order.
//   order fields used here: out_trade_no, custom_order_id, plan_id,
//   total_amount (string, e.g. "1.00"), status (2 = success), product_type.

'use strict';

const crypto = require('node:crypto');

const AFDIAN_API = 'https://afdian.com/api/open/query-order';
const DEFAULT_PLAN_ID = '0b90b698f0b811f1b32652540083324c';
const MIN_AMOUNT = 1.0;
const MAX_PAGES = 2;
const PER_PAGE = 100;

function signParams(token, userId, params, ts) {
  // Exactly the documented formula: md5(token + "params" + params +
  // "ts" + ts + "user_id" + userId). `params` must be the exact JSON
  // string that is sent in the body, and ts the exact value sent.
  return crypto
    .createHash('md5')
    .update(token + 'params' + params + 'ts' + ts + 'user_id' + userId)
    .digest('hex');
}

async function queryOrders(userId, token, page) {
  const params = JSON.stringify({ page, per_page: PER_PAGE });
  const ts = String(Math.floor(Date.now() / 1000));
  const sign = signParams(token, userId, params, ts);
  const res = await fetch(AFDIAN_API, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ user_id: userId, params, ts, sign }),
  });
  if (!res.ok) {
    throw new Error('afdian_http_' + res.status);
  }
  const data = await res.json();
  if (data.ec !== 200) {
    // Afdian returns ec != 200 on signature / parameter errors.
    // Do not echo Afdian's debug payload: it can contain the signed
    // string used for debugging, which must not leak to the client.
    throw new Error('afdian_ec_' + data.ec);
  }
  const list = data && data.data && Array.isArray(data.data.list)
    ? data.data.list
    : [];
  return list;
}

async function queryOrderByOutTradeNo(userId, token, outTradeNo) {
  // Direct lookup by Afdian order number. query-order accepts
  // {"out_trade_no": "..."}; per_page 1 is enough, it is a unique key.
  const params = JSON.stringify({ out_trade_no: outTradeNo, per_page: 1 });
  const ts = String(Math.floor(Date.now() / 1000));
  const sign = signParams(token, userId, params, ts);
  const res = await fetch(AFDIAN_API, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ user_id: userId, params, ts, sign }),
  });
  if (!res.ok) {
    throw new Error('afdian_http_' + res.status);
  }
  const data = await res.json();
  if (data.ec !== 200) {
    // Same rule as above: never echo Afdian's debug payload.
    throw new Error('afdian_ec_' + data.ec);
  }
  const list = data && data.data && Array.isArray(data.data.list)
    ? data.data.list
    : [];
  return list.length ? list[0] : null;
}

function json(statusCode, body) {
  return {
    statusCode,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  };
}

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') {
    return json(405, { paid: false, reason: 'method_not_allowed', message: '只支持 POST 请求' });
  }

  let customOrderId = '';
  let outTradeNo = '';
  try {
    const body = JSON.parse(event.body || '{}');
    customOrderId = typeof body.custom_order_id === 'string'
      ? body.custom_order_id.trim()
      : '';
    outTradeNo = typeof body.out_trade_no === 'string'
      ? body.out_trade_no.trim()
      : '';
  } catch (_e) {
    return json(400, { paid: false, reason: 'bad_request', message: '请求格式不对，请刷新页面再试' });
  }
  if (!customOrderId && !outTradeNo) {
    return json(400, { paid: false, reason: 'bad_request', message: '缺少订单号，请先点去爱发电支付' });
  }

  const userId = process.env.AFDIAN_USER_ID || '';
  const token = process.env.AFDIAN_TOKEN || '';
  const planId = process.env.AFDIAN_PLAN_ID || DEFAULT_PLAN_ID;
  if (!userId || !token) {
    // Config error, not a payment failure. Never reveal which var is missing.
    return json(200, {
      paid: false,
      reason: 'config_error',
      message: '后台还没配好爱发电密钥，请先按说明配好再试',
    });
  }

  let found = null;
  try {
    if (outTradeNo) {
      // Fallback path: direct lookup by Afdian order number.
      found = await queryOrderByOutTradeNo(userId, token, outTradeNo);
    } else {
      // Original path: scan recent orders for the custom_order_id.
      // This block is unchanged from v1.
      for (let page = 1; page <= MAX_PAGES; page += 1) {
        const list = await queryOrders(userId, token, page);
        found = list.find((o) => o && o.custom_order_id === customOrderId) || null;
        if (found) break;
        if (list.length < PER_PAGE) break; // No more pages to search.
      }
    }
  } catch (err) {
    console.error('verify-order: Afdian query failed');
    return json(200, {
      paid: false,
      reason: 'afdian_error',
      message: '爱发电那边暂时查不到，稍后再试',
    });
  }

  if (!found) {
    return json(200, {
      paid: false,
      reason: 'not_found',
      message: outTradeNo
        ? '没查到这个爱发电订单号，请确认号码没输错、付的是 ¥1 这一档'
        : '还没查到这笔付款，确认付的是 ¥1 这一档、等十几秒再点一次',
    });
  }
  if (String(found.plan_id) !== String(planId)) {
    return json(200, {
      paid: false,
      reason: 'plan_mismatch',
      message: '查到的订单不是 ¥1 这一档，请确认付的是正确的商品',
    });
  }
  if (Number(found.status) !== 2) {
    return json(200, {
      paid: false,
      reason: 'not_paid',
      message: '这笔订单还没付款成功，请确认支付已完成再点一次',
    });
  }
  if (Number.parseFloat(found.total_amount) < MIN_AMOUNT) {
    return json(200, {
      paid: false,
      reason: 'amount_mismatch',
      message: '这笔订单的金额不对，请确认付的是 ¥1.00',
    });
  }

  return json(200, {
    paid: true,
    out_trade_no: found.out_trade_no,
    total_amount: found.total_amount,
    message: '已核对到付款，正在打开结果',
  });
};
