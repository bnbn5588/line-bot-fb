/* eslint-disable linebreak-style */
/* eslint-disable object-curly-spacing */
/* eslint-disable spaced-comment */
/* eslint-disable quote-props */
/* eslint-disable comma-dangle */
/* eslint-disable indent */
/* eslint-disable operator-linebreak */
/* eslint-disable linebreak-style */
/* eslint-disable camelcase */
/* eslint-disable max-len */
/* eslint-disable require-jsdoc */
/**
 * Import function triggers from their respective submodules:
 *
 * const {onCall} = require("firebase-functions/v2/https");
 * const {onDocumentWritten} = require("firebase-functions/v2/firestore");
 *
 * See a full list of supported triggers at https://firebase.google.com/docs/functions
 */

/*
const {onRequest} = require("firebase-functions/v2/https");
const logger = require("firebase-functions/logger");
*/

// Create and deploy your first functions
// https://firebase.google.com/docs/functions/get-started

// exports.helloWorld = onRequest((request, response) => {
//   logger.info("Hello logs!", {structuredData: true});
//   response.send("Hello from Firebase!");
// });

const functions = require("firebase-functions/v1");
const axios = require("axios"); // Import axios for making HTTP requests
const crypto = require("crypto"); // Built-in — used to verify the LINE signature
// Import the moment-timezone library to work with time zones
const moment = require("moment-timezone");

// index.js or app.js
require("dotenv").config(); // Load .env file

const API_URL = process.env.API_URL;
const API_KEY = process.env.API_KEY;

const LINE_MESSAGING_API = "https://api.line.me/v2/bot/message";
const LINE_HEADER = {
  "Content-Type": "application/json",
  Authorization: `Bearer ${process.env.LB_KEY}`,
};

const LINE_CHANNEL_SECRET = process.env.LINE_CHANNEL_SECRET;

// The LIFF web app (not secret). Card "แก้ไข" buttons open LIFF_URL?edit=<id>.
const LIFF_URL = process.env.LIFF_URL || "https://liff.line.me/2012532003-r80iatKj";

// Verify the X-Line-Signature header so only LINE can invoke this webhook.
// Fails closed: without LINE_CHANNEL_SECRET every request is rejected.
function isValidLineSignature(req) {
  if (!LINE_CHANNEL_SECRET) {
    console.error("LINE_CHANNEL_SECRET is not set — rejecting all webhook requests.");
    return false;
  }
  const signature = req.get("x-line-signature");
  if (!signature || !req.rawBody) {
    return false;
  }
  const expected = crypto
    .createHmac("sha256", LINE_CHANNEL_SECRET)
    .update(req.rawBody)
    .digest("base64");
  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Log an error without the request config: axios errors carry the URL (the
// Places URL contains G_API_KEY) and headers (LINE token, backend API key).
function safeError(error) {
  if (!error) return error;
  const status = error.response && error.response.status;
  const code = error.code;
  const apiMessage =
    error.response && error.response.data &&
    (error.response.data.message || error.response.data.error_message || error.response.data.status);
  return [error.name, code, status, apiMessage || error.message].filter(Boolean).join(" | ");
}

// Deployed to Singapore (asia-southeast1) — the closest GCP region to Thailand.
// maxInstances caps how far a flood of webhooks can scale (and bill).
exports.LineBot = functions
  .region("asia-southeast1")
  .runWith({ maxInstances: 10 })
  .https.onRequest(async (req, res) => {
  // Reject anything that is not a signed request from LINE
  if (!isValidLineSignature(req)) {
    console.error("Invalid X-Line-Signature — rejecting request");
    res.status(401).send("Invalid signature");
    return;
  }

  // LINE sends an empty events array during webhook verification
  const events = (req.body && req.body.events) || [];

  // A single webhook can carry several events (e.g. messages sent in quick
  // succession). Handle them all, in order — previously only events[0] was
  // processed and the rest were silently dropped.
  for (const ev of events) {
    await handleEvent(ev);
  }

  // Always 200 so LINE does not redeliver the webhook. Redelivery would re-run
  // non-idempotent work (e.g. a /add insert that already succeeded) and
  // double-count transactions.
  res.status(200).send("OK");
});

const GROUP_NOTICE =
  "บอทนี้ใช้ได้เฉพาะแชทส่วนตัว เพื่อไม่ให้คนอื่นในกลุ่มเห็นยอดเงินของคุณ กรุณาทักบอทในแชท 1:1\n" +
  "This bot only works in a 1:1 chat, so others in the group cannot see your money.";

async function handleEvent(ev) {
  if (!ev.replyToken) {
    return;
  }
  // Group and room chats: answers (sums, balances, notes) would be visible to
  // everyone there. Say so once when added, otherwise stay silent.
  if (!ev.source || ev.source.type !== "user") {
    if (ev.type === "join") {
      try {
        await axios.post(
          `${LINE_MESSAGING_API}/reply`,
          { replyToken: ev.replyToken, messages: [{ type: "text", text: GROUP_NOTICE }] },
          { headers: LINE_HEADER },
        );
      } catch (error) {
        console.error("Error sending group notice:", safeError(error));
      }
    }
    return;
  }
  const isPostback = ev.type === "postback" && ev.postback;
  // Other non-message events (follow, unfollow, ...) are ignored
  if (!isPostback && (ev.type !== "message" || !ev.message)) {
    return;
  }

  // The handlers read event.events[0]; wrap this event in that shape.
  const single = { events: [ev] };

  let responseText;
  try {
    if (isPostback) {
      responseText = await handle_postback(ev);
    } else if (ev.message.type === "location") {
      responseText = await handle_location(single);
    } else if (ev.message.type === "text") {
      responseText = await handle_message(single);
    } else {
      return; // sticker, image, ... — not supported
    }
  } catch (error) {
    console.error("Error processing message:", safeError(error));
    return;
  }

  try {
    await reply(single, responseText);
  } catch (replyError) {
    console.error(
      "Error sending reply to LINE: ",
      safeError(replyError),
    );
  }
}

function getMRange(indate) {
  const splited = indate.split("-");
  const nyear = parseInt(splited[0]);
  const nmonth = parseInt(splited[1]);

  const firstDayOfMonth = new Date(nyear, nmonth - 1, 1);
  const lastDayOfMonth = new Date(nyear, nmonth, 0);
  const mrange = [firstDayOfMonth.getDate(), lastDayOfMonth.getDate()];

  return mrange;
}

// Turn a failed backend call into a message that is safe to show the user,
// instead of raw axios text like "Request failed with status code 404".
function apiErrorMessage(error, notFoundMessage) {
  const status = error && error.response && error.response.status;
  const apiMessage =
    error && error.response && error.response.data && error.response.data.message;
  console.error(
    "Backend API error:",
    status || "no response",
    apiMessage || (error && error.message),
  );
  if (status === 404) {
    return notFoundMessage || "No data found in this wallet yet.";
  }
  if (status === 400 && apiMessage) {
    return apiMessage;
  }
  return "Sorry, the service is temporarily unavailable. Please try again in a moment.";
}

// Parse an amount token such as "-120", "+1,500.50". Commas are only allowed
// as thousands separators. Returns the number, or null when invalid
// (previously "-1,000" was silently saved as -1 and "-120abc" as -120).
function parseAmount(token) {
  const pattern = /^[+-](\d{1,3}(,\d{3})+|\d+)(\.\d{1,2})?$/;
  if (!pattern.test(token)) {
    return null;
  }
  const value = Number(token.replace(/,/g, ""));
  if (!Number.isFinite(value) || value === 0 || Math.abs(value) >= 1e7) {
    return null;
  }
  return value;
}

const UNKNOWN_COMMAND_HINT = "Type 'help' to see all commands (ภาษาไทย: พิมพ์ 'ช่วยเหลือ').";

// Words that show the help text, and its language
const HELP_WORDS = { help: "en", "ช่วยเหลือ": "th", "วิธีใช้": "th", "คำสั่ง": "th" };

async function getHelpMessage(lang = "en") {
  return helpText(await fetchHelp(lang));
}

// Returns the user's current wallet, or null if they have none.
// Any other failure (backend down, timeout, 5xx) is thrown so the caller does
// not mistake an outage for "no wallet" and prompt the user to create another.
async function getWallet(userid) {
  try {
    const response = await axios.get(`${API_URL}/wallet`, {
      params: { userid },
      headers: {
        "Content-Type": "application/json",
        "x-api-key": API_KEY,
      },
    });

    if (response.data.status === "success" && response.data.data.length > 0) {
      const wallet = response.data.data[0];

      return {
        wallet_id: String(wallet[0]),
        wallet_name: String(wallet[1]),
        timezone: String(wallet[2]),
      };
    }
    return null;
  } catch (error) {
    if (error.response && error.response.status === 404) {
      return null;
    }
    throw error;
  }
}

async function handle_message(event) {
  let res_message = "-";

  try {
    // A new line counts as a space ("-120" then "lunch" on the next line)
    const msg_from_user = event.events[0].message.text.replace(/\s+/g, " ").trim();
    const userid = event.events[0].source.userId;
    const extracted = msg_from_user.split(" ");
    const inst_from_user = extracted[0].toLowerCase();

    // Log the command, not the user's text (amounts and notes are personal data)
    const cmd = /^[+-]/.test(inst_from_user) ? "add" : inst_from_user.slice(0, 20);
    console.log("command:", cmd, "user:", "…" + String(userid).slice(-6));

    // Create Wallet
    if (inst_from_user === "create") {
      // The timezone is the last word; the name is everything before it
      // and may have spaces ("create เงิน เก็บ Asia/Bangkok").
      if (extracted.length < 3) {
        return (
          "Usage: create [wallet_name] [timezone]\n" +
          "For example, 'create main Asia/Bangkok'"
        );
      }
      const walletName = extracted.slice(1, -1).join(" ");
      const walletTz = extracted[extracted.length - 1];
      try {
        const response = await axios.post(
          `${API_URL}/createWallet`,
          {
            uname: userid,
            wallet_name: walletName,
            timezone: walletTz,
          },
          {
            headers: {
              "Content-Type": "application/json",
              "x-api-key": API_KEY,
            },
          },
        );
        res_message =
          `[${response.data.data.wallet_id}] ${response.data.data.wallet_name} created successfully!\n` +
          `[${response.data.data.wallet_id}] ${response.data.data.wallet_name} is your current wallet (${response.data.data.timezone})`;
        return res_message;
      } catch (error) {
        return apiErrorMessage(error);
      }
    }

    // Help does not need a wallet — new users must be able to see it.
    if (Object.hasOwn(HELP_WORDS, inst_from_user)) {
      // "help text" / "ช่วยเหลือ ข้อความ" still gives the plain-text version
      try {
        if (extracted.length === 1) {
          return await helpCarousel(HELP_WORDS[inst_from_user]);
        }
        return await getHelpMessage(HELP_WORDS[inst_from_user]);
      } catch (error) {
        return apiErrorMessage(error);
      }
    }

    // Monthly summary on/off ("ปิดสรุปรายเดือน" / "เปิดสรุปรายเดือน", or
    // "summary off" / "summary on"); the backend pushes it on the 1st.
    const summaryOn =
      inst_from_user === "เปิดสรุปรายเดือน" || (inst_from_user === "summary" && extracted[1] === "on" && extracted.length === 2) ? true
      : inst_from_user === "ปิดสรุปรายเดือน" || (inst_from_user === "summary" && extracted[1] === "off" && extracted.length === 2) ? false
      : null;
    if (summaryOn !== null && (extracted.length === 1 || inst_from_user === "summary")) {
      try {
        await axios.post(`${API_URL}/summarySetting`, { uname: userid, on: summaryOn }, {
          headers: { "Content-Type": "application/json", "x-api-key": API_KEY },
        });
        return summaryOn
          ? "เปิดสรุปรายเดือนแล้ว 📊 จะส่งสรุปเดือนที่แล้วให้ทุกวันที่ 1 ตอน 9 โมงเช้า (เวลาไทย)\nพิมพ์ \"ปิดสรุปรายเดือน\" เพื่อหยุดรับ"
          : "ปิดสรุปรายเดือนแล้ว จะไม่ส่งสรุปให้อีก\nพิมพ์ \"เปิดสรุปรายเดือน\" ถ้าอยากรับอีกครั้ง";
      } catch (error) {
        return apiErrorMessage(error, "No wallet found, please create wallet first");
      }
    }

    // Weekly summary / 21:00 reminder on-off ("เปิดเตือนจด", "weekly on", ...)
    const notifyKey = msg_from_user.toLowerCase();
    const notifyCmd = Object.hasOwn(NOTIFY_WORDS, notifyKey) ? NOTIFY_WORDS[notifyKey] : null;
    if (notifyCmd) {
      try {
        await axios.post(`${API_URL}/summarySetting`, { uname: userid, kind: notifyCmd.kind, on: notifyCmd.on }, {
          headers: { "Content-Type": "application/json", "x-api-key": API_KEY },
        });
        return NOTIFY_REPLY[`${notifyCmd.kind}:${notifyCmd.on}`];
      } catch (error) {
        return apiErrorMessage(error, "No wallet found, please create wallet first");
      }
    }

    // Recurring items of the current wallet ("ประจำ" / "recurring"); they are
    // set in the web app (card "รายการประจำ").
    if (RECURRING_WORDS.has(notifyKey)) {
      try {
        return await recurringList(userid);
      } catch (error) {
        return apiErrorMessage(error, "No wallet found, please create wallet first");
      }
    }

    // Tags ("แท็ก" / "แท็ก รถ" / "tags" / "tag car"): records grouped across
    // categories by "@name" in the note (backend components/tags.js)
    const tagCmd = tagCommand(msg_from_user);
    if (tagCmd) {
      try {
        return await tagReply(userid, tagCmd.tag);
      } catch (error) {
        return apiErrorMessage(error, "No wallet found, please create wallet first");
      }
    }

    // Totals of the current wallet: "วันนี้" / "เมื่อวาน" / "เดือนนี้" (today /
    // yesterday / month), in the wallet's own time zone (backend /api/period).
    if (Object.hasOwn(PERIOD_WORDS, notifyKey)) {
      try {
        return await periodReply(userid, PERIOD_WORDS[notifyKey]);
      } catch (error) {
        return apiErrorMessage(error, "No wallet found, please create wallet first");
      }
    }

    let wallet;
    try {
      wallet = await getWallet(userid);
    } catch (error) {
      return apiErrorMessage(error);
    }

    if (!wallet) {
      res_message =
        "No wallet found, please create wallet\n\n" +
        "create [wallet_name] [timezone]\n" +
        "For example, 'create default_wallet Asia/Taipei'";
      return res_message;
    }
    // Rename the current wallet: "rename เงิน เก็บ" / "เปลี่ยนชื่อกระเป๋า เงินเก็บ"
    if (inst_from_user === "rename" || inst_from_user === "เปลี่ยนชื่อกระเป๋า") {
      const newName = extracted.slice(1).join(" ");
      if (!newName) {
        return "พิมพ์ชื่อใหม่ต่อท้าย เช่น \"rename เงินเก็บ\"\nUsage: rename [new name]";
      }
      try {
        const r = await axios.post(`${API_URL}/manageWallet`, { uname: userid, action: "rename", wallet_name: newName }, { headers: walletHeaders });
        const d = r.data.data;
        return `✏️ เปลี่ยนชื่อกระเป๋า [${d.wallet_id}] แล้ว\n${clip(d.old_name || "-", 60)} → ${clip(d.wallet_name, 60)}`;
      } catch (error) {
        const st = error && error.response && error.response.status;
        if (st === 400) return "ชื่อยาวเกินไป (สูงสุด 150 ไบต์ ประมาณ 50 ตัวอักษรไทย)";
        return apiErrorMessage(error);
      }
    }

    // The trash: "restore wallet" / "กู้กระเป๋า" / "trash"
    if ((inst_from_user === "restore" && (extracted[1] || "").toLowerCase() === "wallet" && extracted.length === 2) ||
        ((inst_from_user === "กู้กระเป๋า" || inst_from_user === "trash" || inst_from_user === "ถังขยะ") && extracted.length === 1)) {
      try {
        return await walletTrashList(userid);
      } catch (error) {
        return apiErrorMessage(error);
      }
    }

    // Delete the current wallet: "delete wallet" / "ลบกระเป๋า" → confirm card
    if ((inst_from_user === "delete" && (extracted[1] || "").toLowerCase() === "wallet" && extracted.length === 2) ||
        (inst_from_user === "ลบกระเป๋า" && extracted.length === 1)) {
      try {
        const r = await axios.post(`${API_URL}/manageWallet`, { uname: userid, action: "info" }, { headers: walletHeaders });
        const d = r.data.data;
        if (d.wallets < 2) {
          return `ลบ [${d.wallet_id}] ${clip(d.wallet_name || "-", 60)} ไม่ได้ เพราะเป็นกระเป๋าเดียวที่มี\nสร้างกระเป๋าใหม่ก่อน เช่น "create main Asia/Bangkok"`;
        }
        return walletDeleteConfirm(d);
      } catch (error) {
        return apiErrorMessage(error);
      }
    }

    const tz = wallet.timezone; // Use wallet's timezone
    const localDatetime = moment.tz(new Date(), tz);

    let justdate = localDatetime.format("YYYY-MM-DD");
    let justhour = localDatetime.format("HH:mm:ss");
    const this_year_n_month = localDatetime.format("YYYY-MM");
    let year_n_month = this_year_n_month;

    if (inst_from_user === "sumall") {
      try {
        const response = await axios.get(`${API_URL}/sumall`, {
          params: {
            uname: userid,
            wallet_id: wallet.wallet_id,
          },
          headers: {
            "Content-Type": "application/json",
            "x-api-key": API_KEY,
          },
        });

        const record_sum = response.data.data.total_balance;
        const record_fristdate = response.data.data.first_date;
        res_message = `[${wallet.wallet_id}] Balance (income + expenses): ${record_sum} since ${record_fristdate}`;
      } catch (error) {
        res_message = apiErrorMessage(error);
      }
    } else if (inst_from_user === "sumbymonth") {
      try {
        const response = await axios.get(`${API_URL}/sumbymonth`, {
          params: {
            uname: userid,
            wallet_id: wallet.wallet_id,
          },
          headers: {
            "Content-Type": "application/json",
            "x-api-key": API_KEY,
          },
        });

        res_message = `[${wallet.wallet_id}] Monthly Balance (income + expenses)\n`;
        for (const row of response.data.data.monthlyExpenses) {
          const newrec = `${row.month}: ${row.totalExpense}`;
          res_message += newrec + "\n";
        }
      } catch (error) {
        res_message = apiErrorMessage(error);
      }
    } else if (inst_from_user === "sumbynote") {
      try {
        const params = {
          uname: userid,
          wallet_id: wallet.wallet_id,
        };

        if (extracted[1]) {
          if (extracted[1] == "-m" && !extracted[2]) {
            params.month = year_n_month;
          } else if (extracted[1] == "-m" && extracted[2]) {
            params.month = extracted[2];
          } else {
            res_message = "Invalid argument found";
            return res_message;
          }
        }

        const response = await axios.get(`${API_URL}/sumbynote`, {
          params: params,
          headers: {
            "Content-Type": "application/json",
            "x-api-key": API_KEY,
          },
        });

        if (!response.data.data) {
          return "No data found";
        }
        res_message = `[${wallet.wallet_id}] Total by Note\n`;
        for (const row of response.data.data.groupedExpenses) {
          const newrec = `${row.note} (${row.count}): ${row.totalExpense}`;
          res_message += newrec + "\n";
        }
      } catch (error) {
        res_message = apiErrorMessage(
          error,
          extracted[1] === "-m"
            ? `No data found in this wallet for ${extracted[2] || year_n_month}.`
            : undefined,
        );
      }
    } else if (inst_from_user === "avgbymonth") {
      try {
        const response = await axios.get(`${API_URL}/sumbymonth`, {
          params: {
            uname: userid,
            wallet_id: wallet.wallet_id,
          },
          headers: {
            "Content-Type": "application/json",
            "x-api-key": API_KEY,
          },
        });

        res_message = `[${wallet.wallet_id}] Average Daily Balance (income + expenses)\n`;
        for (const row of response.data.data.monthlyExpenses) {
          const month_range = getMRange(row.month);
          const num_days =
            row.month === this_year_n_month
              ? localDatetime.date()
              : month_range[1];
          const newrec = `${row.month}: ${(
            row.totalExpense / num_days
          ).toFixed(2)}`;
          res_message += newrec + "\n";
        }
      } catch (error) {
        res_message = apiErrorMessage(error);
      }
    } else if (inst_from_user === "wallet" && extracted.length == 1) {
      try {
        const response = await axios.get(`${API_URL}/wallets`, {
          params: { userid },
          headers: {
            "Content-Type": "application/json",
            "x-api-key": API_KEY,
          },
        });

        res_message = "List of your Wallet \n";
        for (const row of response.data.data) {
          let newrec;
          if (row.wallet_id == wallet.wallet_id) {
            newrec = `*[${row.wallet_id}]: ${row.wallet_name}(tz: ${row.timezone})`;
          } else {
            newrec = `[${row.wallet_id}]: ${row.wallet_name}(tz: ${row.timezone})`;
          }
          res_message += newrec + "\n";
        }
      } catch (error) {
        res_message = apiErrorMessage(error);
      }
    } else if (inst_from_user === "wallet" && extracted.length == 2) {
      try {
        const response = await axios.post(
          `${API_URL}/changeWallet`,
          {
            uname: userid,
            wallet_id: extracted[1],
          },
          {
            headers: {
              "Content-Type": "application/json",
              "x-api-key": API_KEY,
            },
          },
        );
        if (response.data.message) {
          res_message = response.data.message;
        } else {
          res_message = `[${response.data.data.new_wallet_id}] ${response.data.data.new_wallet_name} is your current wallet (${response.data.data.new_wallet_tz})`;
        }
      } catch (error) {
        res_message = apiErrorMessage(error);
      }
    } else if (
      inst_from_user.startsWith("+") ||
      inst_from_user.startsWith("-")
    ) {
      const amount = parseAmount(inst_from_user);
      if (amount === null) {
        return (
          `Invalid amount '${extracted[0]}'.\n` +
          "Use '-' for expense or '+' for income, e.g. '-120 lunch' or '+1,500.50 salary'"
        );
      }

      // -d YYYY-MM-DD and -h HH:mm are words of their own, anywhere after the
      // amount. Only a date / time after them counts: "-d 5 คน" in a note
      // stays part of the note.
      const words = msg_from_user.split(" ").slice(1);
      const noteWords = [];
      for (let i = 0; i < words.length; i++) {
        const w = words[i];
        const next = words[i + 1];
        if (w === "-d" && next !== undefined && /^\d{1,4}[-/.]\d{1,2}[-/.]\d{1,4}$/.test(next)) {
          if (
            !/^\d{4}-\d{2}-\d{2}$/.test(next) ||
            !moment(next, "YYYY-MM-DD", true).isValid()
          ) {
            return `Invalid date '${next}'. Use YYYY-MM-DD, e.g. -d 2026-03-15`;
          }
          // a mistyped year (1926, 2062): the backend takes 2000-01-01 .. 1 year ahead
          const maxDate = moment.utc().add(14, "hours").add(1, "year").format("YYYY-MM-DD"); // same as the backend
          if (next < "2000-01-01" || next > maxDate) {
            return `Date '${next}' is out of range. Use a date from 2000-01-01 to ${maxDate}.`;
          }
          justdate = next;
          year_n_month = next.slice(0, 7);
          i++;
          continue;
        }
        if (w === "-h" && next !== undefined && /^\d{1,2}[:.]\d{1,2}([:.]\d{1,2})?$/.test(next)) {
          // Accept HH:mm (9:30 too) as well as HH:mm:ss (the API needs seconds)
          const hourMatch = /^([01]?\d|2[0-3]):([0-5]\d)(:([0-5]\d))?$/.exec(next);
          if (!hourMatch) {
            return `Invalid time '${next}'. Use HH:mm, e.g. -h 14:30`;
          }
          justhour = `${hourMatch[1].padStart(2, "0")}:${hourMatch[2]}:${hourMatch[4] || "00"}`;
          i++;
          continue;
        }
        noteWords.push(w);
      }

      const targetdate = `${justdate} ${justhour}`;
      const note = noteWords.join(" ").trim();

      if (!note) {
        return (
          "A note is required. Add a short description after the amount.\n" +
          "For example, '-120 lunch' or '+500 salary'"
        );
      }

      try {
        const response = await axios.post(
          `${API_URL}/add`,
          {
            uname: userid,
            wallet_id: wallet.wallet_id,
            exvalue: String(amount),
            targetdate: targetdate,
            detail: note,
          },
          {
            headers: {
              "Content-Type": "application/json",
              "x-api-key": API_KEY,
            },
          },
        );

        let num_days = 0;
        if (year_n_month === this_year_n_month) {
          num_days = localDatetime.date();
        } else {
          const month_range = getMRange(year_n_month);
          num_days = month_range[1];
        }

        const d = response.data.data;
        if (d.id && d.category) {
          // New backend: reply with a card that has category / edit / delete buttons
          res_message = {
            messages: [recordCard(d, { wallet, time: justhour, avg: d.sum_month / num_days })],
          };
        } else {
          const res_message1 = `[${d.wallet_id}] Balance on ${d.targetdate} = ${d.sum_day}`;
          let res_message2 = `\n\n**This Month (income + expenses)**\n`;
          res_message2 += "Total = " + d.sum_month + "\n";
          res_message2 += "Avg./day = " + (d.sum_month / num_days).toFixed(2);
          res_message = res_message1 + res_message2;
        }
      } catch (error) {
        res_message = apiErrorMessage(error);
      }
    } else {
      res_message = `Unknown command '${extracted[0]}'. ${UNKNOWN_COMMAND_HINT}`;
    }
  } catch (err) {
    console.error("handle_message failed:", safeError(err));
    // Must stay a string — reply() sends this straight to LINE as message text.
    res_message = "Sorry, something went wrong. Please try again.";
  }

  return res_message;
  //reply(event, res_message);
}

async function handle_location(event) {
  const latitude = event.events[0].message.latitude;
  const longitude = event.events[0].message.longitude;
  // Make a nearby search request to Google Places API

  const apiKey = process.env.G_API_KEY;
  if (!apiKey) {
    console.error("G_API_KEY is not set");
    return "Location feature is not configured. Please contact the admin.";
  }
  const radius = 1000; // Radius in meters
  const places = []; // Open/confirmed places
  const fallbackPlaces = []; // Operational places with no hours data

  // Places API (New) Nearby Search: one call returns up to 20 places with the
  // name, Maps link, rating and open-now state (the old API needed up to 3 paged
  // calls, 2 s apart, plus a details call for the chosen place).
  let results;
  try {
    const response = await axios.post(
      "https://places.googleapis.com/v1/places:searchNearby",
      {
        includedTypes: ["restaurant"],
        maxResultCount: 20,
        locationRestriction: { circle: { center: { latitude, longitude }, radius } },
      },
      {
        headers: {
          "X-Goog-Api-Key": apiKey,
          "X-Goog-FieldMask": "places.id,places.displayName,places.googleMapsUri,places.rating,places.businessStatus,places.currentOpeningHours.openNow",
        },
        timeout: 10000,
      },
    );
    results = (response.data && response.data.places) || [];
  } catch (error) {
    console.error("Error fetching nearby places:", safeError(error));
    return "Error fetching nearby places. Please try again later.";
  }

  for (const place of results) {
    if (place.businessStatus && place.businessStatus !== "OPERATIONAL") continue;
    const openNow = place.currentOpeningHours && place.currentOpeningHours.openNow;
    if (openNow === true) {
      places.push(place);
    } else if (openNow === undefined) {
      // No hours data — keep as fallback in case all others are closed
      fallbackPlaces.push(place);
    }
    // openNow === false means confirmed closed — skip entirely
  }

  let usingFallback = false;
  if (places.length === 0 && fallbackPlaces.length === 0) {
    return "No restaurants found nearby. Try sharing a different location.";
  }
  if (places.length === 0) {
    places.push(...fallbackPlaces);
    usingFallback = true;
  }

  // Weight by rating. Places with no rating (common for small/new restaurants)
  // get a neutral weight — an undefined rating used to make totalWeight NaN,
  // so nothing was ever selected and the user got an error.
  const UNRATED_WEIGHT = 2.5;
  const weightOf = (place) =>
    typeof place.rating === "number" && place.rating > 0
      ? place.rating
      : UNRATED_WEIGHT;
  const totalWeight = places.reduce((acc, place) => acc + weightOf(place), 0);

  // Generate a random number between 0 and the total weight
  const randomWeight = Math.random() * totalWeight;

  // Iterate over places and find the randomly selected place
  let cumulativeWeight = 0;
  let selectedPlace = places[places.length - 1]; // guard against float rounding
  for (const place of places) {
    cumulativeWeight += weightOf(place);
    if (cumulativeWeight >= randomWeight) {
      selectedPlace = place;
      break;
    }
  }

  const name = (selectedPlace.displayName && selectedPlace.displayName.text) || "Restaurant";
  const googleMapsLink = selectedPlace.googleMapsUri ||
    `https://www.google.com/maps/place/?q=place_id:${selectedPlace.id}`;
  const note = usingFallback
    ? "\n(Hours unavailable — may not be open right now)"
    : "";
  return `Randomly selected place: ${name}\nGoogle Maps link: ${googleMapsLink}${note}`;
}

// LINE rejects the whole reply if any text message is over 5000 characters,
// and a reply may hold at most 5 messages. Split long text on line breaks.
const LINE_MAX_TEXT = 5000;
const LINE_MAX_MESSAGES = 5;

function splitForLine(text) {
  const chunks = [];
  let current = "";
  for (const line of String(text).split("\n")) {
    // A single line longer than the limit is hard-cut
    for (let i = 0; i < Math.max(line.length, 1); i += LINE_MAX_TEXT) {
      const piece = line.slice(i, i + LINE_MAX_TEXT);
      const candidate = current === "" ? piece : current + "\n" + piece;
      if (candidate.length > LINE_MAX_TEXT) {
        chunks.push(current);
        current = piece;
      } else {
        current = candidate;
      }
    }
  }
  chunks.push(current);

  if (chunks.length > LINE_MAX_MESSAGES) {
    const kept = chunks.slice(0, LINE_MAX_MESSAGES);
    const note = "\n… (truncated — too long for LINE)";
    kept[LINE_MAX_MESSAGES - 1] =
      kept[LINE_MAX_MESSAGES - 1].slice(0, LINE_MAX_TEXT - note.length) + note;
    return kept;
  }
  return chunks.map((c) => (c === "" ? "-" : c));
}

// response: a string (sent as text, split if long) or { messages: [...],
// quickReply? }. The quick-reply buttons go on the last message.
const reply = (bodyResponse, response) => {
  const messages =
    response && typeof response === "object" && Array.isArray(response.messages)
      ? response.messages.slice(0, LINE_MAX_MESSAGES)
      : splitForLine(response).map((text) => ({ type: "text", text }));
  const qr = (response && response.quickReply) || defaultQuickReply();
  if (qr && messages.length) {
    messages[messages.length - 1] = { ...messages[messages.length - 1], quickReply: qr };
  }
  return axios.post(
    `${LINE_MESSAGING_API}/reply`,
    {
      replyToken: bodyResponse.events[0].replyToken,
      messages,
    },
    { headers: LINE_HEADER },
  );
};

// ---------- chat UI: quick reply, record card, postback buttons

// Shortcut buttons above the keyboard (shown under the bot's latest reply).
function defaultQuickReply() {
  const msg = (label, text) => ({ type: "action", action: { type: "message", label, text } });
  return {
    items: [
      msg("📆 วันนี้", "วันนี้"),
      msg("🗓️ เดือนนี้", "เดือนนี้"),
      msg("📊 ยอดรวม", "sumall"),
      msg("📅 รายเดือน", "sumbymonth"),
      msg("🏷️ โน้ตเดือนนี้", "sumbynote -m"),
      msg("👛 กระเป๋า", "wallet"),
      { type: "action", action: { type: "uri", label: "🌐 เปิดเว็บ", uri: LIFF_URL } },
      { type: "action", action: { type: "location", label: "📍 สุ่มร้านอาหาร" } },
      msg("❓ วิธีใช้", "ช่วยเหลือ"),
    ],
  };
}

const fmtMoney = (v, signed = true) => {
  const n = Number(v) || 0;
  const s = Math.abs(n).toLocaleString("en-US", { maximumFractionDigits: 2 });
  return n < 0 ? "−" + s : (signed && n > 0 ? "+" : "") + s;
};
// LINE limits: label 20 chars, postback data 300 chars, text 2000 in a flex text
// Counts code points, so an emoji is never cut in half (LINE refuses a flex
// message with half an emoji in it)
const clip = (t, n) => {
  const c = Array.from(String(t));
  return c.length > n ? c.slice(0, n - 1).join("") + "…" : c.join("");
};

function kv(label, value) {
  return {
    type: "box", layout: "horizontal", contents: [
      { type: "text", text: label, size: "sm", color: "#77766f", flex: 0 },
      { type: "text", text: value, size: "sm", color: "#0b0b0b", align: "end" },
    ],
  };
}

// Card shown after a record is saved.
function recordCard(d, { wallet, time, avg }) {
  const cat = d.category;
  const isIncome = Number(d.exvalue) > 0;
  const kind = isIncome ? "i" : "e";
  const walletName = wallet && wallet.wallet_name ? `[${wallet.wallet_id}] ${wallet.wallet_name}` : `[${d.wallet_id}]`;
  return {
    type: "flex",
    altText: clip(`${d.budget ? budgetText(d.budget) + " · " : ""}บันทึก ${fmtMoney(d.exvalue)} ${d.detail} (${cat.icon} ${cat.label})${d.tag ? ` @${d.tag}` : ""}`, 400),
    contents: {
      type: "bubble",
      size: "kilo",
      body: {
        type: "box", layout: "vertical", spacing: "sm", paddingAll: "16px",
        contents: [
          { type: "text", text: `${cat.icon} ${cat.label}`, size: "xs", color: "#52514e" },
          // The backend asks Gemini after replying (ai_pending): say so, so the
          // user does not fix the category by hand.
          ...(cat.ai_pending ? [{ type: "text", text: "🤖 เดี๋ยว AI ช่วยจัดหมวดให้นะ", size: "xxs", color: "#77766f", wrap: true }] : []),
          { type: "text", text: clip(d.detail, 200), weight: "bold", size: "md", wrap: true, color: "#0b0b0b" },
          { type: "text", text: fmtMoney(d.exvalue), weight: "bold", size: "xxl", color: isIncome ? "#256abf" : "#d03b3b" },
          ...(d.budget ? [{ type: "text", text: budgetText(d.budget), size: "xs", wrap: true, weight: "bold",
            color: d.budget.level === "over" ? "#d03b3b" : "#b86e00", margin: "sm" }] : []),
          ...(d.tag ? [{ type: "text", text: tagLine(d), size: "xs", wrap: true, color: "#52514e", margin: "sm" }] : []),
          { type: "separator", margin: "md" },
          { type: "box", layout: "vertical", spacing: "xs", margin: "md", contents: [
            kv("วันที่", `${d.targetdate} ${String(time || "").slice(0, 5)}`.trim()),
            kv("ยอดวันนี้", fmtMoney(d.sum_day)),
            kv("ยอดเดือนนี้", fmtMoney(d.sum_month)),
            kv("เฉลี่ย/วัน", Number.isFinite(avg) ? fmtMoney(avg.toFixed(2)) : "-"),
            kv("กระเป๋า", clip(walletName, 40)),
          ] },
        ],
      },
      // Two rows: three buttons side by side are too narrow for Thai labels
      footer: {
        type: "box", layout: "vertical", spacing: "sm", paddingAll: "8px",
        contents: [
          { type: "button", style: "secondary", height: "sm",
            action: { type: "postback", label: "🏷️ เปลี่ยนหมวด", data: `a=cat&id=${d.id}&k=${kind}` } },
          { type: "box", layout: "horizontal", spacing: "sm", contents: [
            { type: "button", style: "secondary", height: "sm",
              action: { type: "uri", label: "✏️ แก้ไข", uri: `${LIFF_URL}?edit=${d.id}` } },
            { type: "button", style: "secondary", height: "sm", color: "#f6d5d5",
              action: { type: "postback", label: "🗑️ ลบ", data: `a=del&id=${d.id}`, displayText: "ลบรายการนี้" } },
          ] },
        ],
      },
    },
  };
}

// "🏷️ @รถ · เดือนนี้ −3,200 (4 รายการ)" under the amount (d.tag_month from /add:
// the record's month)
function tagLine(d) {
  const m = d.tag_month;
  // a record dated in another month: name that month instead of "เดือนนี้"
  const when = m && m.month && m.current === false ? `เดือน ${thMonthY(m.month)}` : "เดือนนี้";
  return `🏷️ @${d.tag}` + (m && m.count ? ` · ${when} ${fmtMoney(m.expense)} (${m.count} รายการ)` : "");
}

// d.budget from /add or /setCategory: this record took the category past 80%
// of its monthly budget ("near") or over it ("over"). Budgets are set in the web app.
function budgetText(b) {
  if (!b) return null;
  const m = (v) => fmtMoney(v, false);
  if (b.level === "fast") {
    // ran ahead of the month (backend budget.js "fast"; same rule as the web app)
    return `⚡ ${b.icon} ${b.label} ใช้เร็วกว่ากำหนด · ใช้ไป ${b.used}% แต่เดือนผ่านไป ${b.gone}% (${m(b.spent)} / ${m(b.amount)})`;
  }
  return b.level === "over"
    ? `🚨 เกินงบ ${b.icon} ${b.label} แล้ว ${m(b.spent)} / ${m(b.amount)} (เกิน ${m(b.spent - b.amount)})`
    : `⚠️ งบ ${b.icon} ${b.label} ใช้ไป ${b.pct}% แล้ว ${m(b.spent)} / ${m(b.amount)} (เหลือ ${m(b.amount - b.spent)})`;
}

// ---------- help: content comes from the backend (/api/help?lang=),
// this file only draws it. Edit the text in linebot-backend/components/help.js.
const C = { ink: "#0b0b0b", sub: "#52514e", muted: "#77766f", code: "#256abf" };

async function fetchHelp(lang) {
  const r = await axios.get(`${API_URL}/help`, {
    params: { lang },
    headers: { "Content-Type": "application/json", "x-api-key": API_KEY },
  });
  return r.data.data;
}

function helpRow([cmd, desc, example], eg) {
  const box = [
    { type: "text", text: String(cmd), size: "sm", weight: "bold", color: C.code, wrap: true },
    { type: "text", text: String(desc), size: "sm", color: C.ink, wrap: true },
  ];
  if (example) box.push({ type: "text", text: `${eg}  ${example}`, size: "xs", color: C.muted, wrap: true });
  return { type: "box", layout: "vertical", spacing: "xs", contents: box };
}

function helpButtons(buttons) {
  let firstLink = true;
  return (buttons || []).slice(0, 6).map((b) => {
    if (b.uri) {
      const primary = firstLink;
      firstLink = false;
      return { type: "button", style: primary ? "primary" : "secondary", height: "sm", ...(primary ? { color: "#256abf" } : {}),
        action: { type: "uri", label: clip(b.label, 20), uri: b.uri } };
    }
    return { type: "button", style: "secondary", height: "sm",
      action: { type: "message", label: clip(b.label, 20), text: String(b.text) } };
  });
}

function helpBubble(card, eg) {
  const body = [
    ...(card.rows || []).map((r) => helpRow(r, eg)),
    ...(card.lines || []).map((t) => ({ type: "text", text: String(t), size: "sm", color: C.sub, wrap: true })),
  ];
  if (card.note) body.push({ type: "text", text: String(card.note), size: "xs", color: C.muted, wrap: true });
  if (!body.length) body.push({ type: "text", text: " ", size: "xs" });
  const footer = helpButtons(card.buttons);
  return {
    type: "bubble", size: "kilo",
    header: { type: "box", layout: "vertical", paddingBottom: "4px",
      contents: [{ type: "text", text: String(card.title), weight: "bold", size: "md", color: C.ink, wrap: true }] },
    body: { type: "box", layout: "vertical", spacing: "md", paddingTop: "4px", contents: body },
    ...(footer.length ? { footer: { type: "box", layout: "vertical", spacing: "sm", paddingTop: "0px", contents: footer } } : {}),
  };
}

async function helpCarousel(lang) {
  const h = await fetchHelp(lang);
  if (!Array.isArray(h.cards) || !h.cards.length) {
    return helpText(h); // backend without cards: plain text
  }
  return {
    messages: [{
      type: "flex",
      altText: clip(h.alt || h.title || "Help", 400),
      contents: { type: "carousel", contents: h.cards.slice(0, 12).map((c) => helpBubble(c, h.eg || "e.g.")) },
    }],
  };
}

// Plain-text version built from the same cards
function helpText(h) {
  if (!Array.isArray(h.cards)) {
    return (h.commands || []).map((row, i) => `${i + 1}). ${row.name}\n- ${row.description}\n>> ${row.command}`).join("\n");
  }
  const other = h.lang === "th" ? "English: type 'help'" : "ภาษาไทย: พิมพ์ 'ช่วยเหลือ'";
  const out = [`📖 ${h.title} (${other})`];
  for (const c of h.cards) {
    out.push("", c.title);
    for (const [cmd, desc, ex] of c.rows || []) out.push(`• ${cmd} — ${desc}${ex ? ` (${h.eg} ${ex})` : ""}`);
    for (const t of c.lines || []) out.push(`• ${t}`);
    for (const b of c.buttons || []) out.push(b.uri ? `• ${b.label}: ${b.uri}` : `• ${b.label}: ${b.text}`);
    if (c.note) out.push(`  ${c.note}`);
  }
  return out.join("\n");
}

let categoryCache = null;
async function getCategories() {
  if (categoryCache) return categoryCache;
  const r = await axios.get(`${API_URL}/categories`, { headers: { "x-api-key": API_KEY } });
  categoryCache = r.data.data;
  return categoryCache;
}

// Opt-in notifications (backend components/notify.js)
const NOTIFY_WORDS = {
  "เปิดเตือนจด": { kind: "remind", on: true }, "เตือนจด": { kind: "remind", on: true }, "remind on": { kind: "remind", on: true },
  "ปิดเตือนจด": { kind: "remind", on: false }, "remind off": { kind: "remind", on: false },
  "เปิดสรุปรายสัปดาห์": { kind: "weekly", on: true }, "weekly on": { kind: "weekly", on: true },
  "ปิดสรุปรายสัปดาห์": { kind: "weekly", on: false }, "weekly off": { kind: "weekly", on: false },
};
const NOTIFY_REPLY = {
  "remind:true": "เปิดเตือนจดแล้ว 📝 ถ้าวันไหนยังไม่ได้จดเลย บอทจะเตือนตอน 3 ทุ่ม (เวลาไทย)\nพิมพ์ \"ปิดเตือนจด\" เพื่อหยุด",
  "remind:false": "ปิดเตือนจดแล้ว\nพิมพ์ \"เปิดเตือนจด\" ถ้าอยากให้เตือนอีกครั้ง",
  "weekly:true": "เปิดสรุปรายสัปดาห์แล้ว 🗓️ จะส่งสรุปสัปดาห์ที่แล้วให้ทุกวันจันทร์ 9 โมงเช้า (เวลาไทย)\nพิมพ์ \"ปิดสรุปรายสัปดาห์\" เพื่อหยุด",
  "weekly:false": "ปิดสรุปรายสัปดาห์แล้ว\nพิมพ์ \"เปิดสรุปรายสัปดาห์\" ถ้าอยากรับอีกครั้ง",
};

const walletHeaders = { "Content-Type": "application/json", "x-api-key": API_KEY };

// ---------- recurring items (backend components/recurring.js)
const RECURRING_WORDS = new Set(["ประจำ", "รายการประจำ", "recurring"]);
// The "ยกเลิก" buttons on the 07:00 message work for 7 days.
const RECURRING_UNDO_TTL_MS = 7 * 24 * 3600 * 1000;
const TH_MONTHS = ["ม.ค.", "ก.พ.", "มี.ค.", "เม.ย.", "พ.ค.", "มิ.ย.", "ก.ค.", "ส.ค.", "ก.ย.", "ต.ค.", "พ.ย.", "ธ.ค."];
const thDate = (d) => {
  const [, m, day] = String(d).split("-").map(Number);
  return m ? `${day} ${TH_MONTHS[m - 1]}` : String(d);
};

// "15 ธ.ค. 70": with the Thai year (2 digits), for end dates
const thDateY = (d) => `${thDate(d)} ${String((Number(String(d).slice(0, 4)) + 543) % 100).padStart(2, "0")}`;

// "⏭ ถัดไป: ค่าเช่า 15 ธ.ค. (อีก 5 วัน)" — the soonest record of the list
function recurringNext(items, tz) {
  const up = items.filter((x) => x.next_date).sort((a, b) => (a.next_date < b.next_date ? -1 : a.next_date > b.next_date ? 1 : 0));
  if (!up.length) return "";
  const x = up[0];
  const same = up.filter((y) => y.next_date === x.next_date).length - 1;
  const today = moment.tz(tz && moment.tz.zone(tz) ? tz : "Asia/Bangkok").format("YYYY-MM-DD");
  const n = moment.utc(x.next_date).diff(moment.utc(today), "days");
  const rel = n <= 0 ? "วันนี้" : n === 1 ? "พรุ่งนี้" : `อีก ${n} วัน`;
  return `⏭ ถัดไป: ${clip(x.note, 40)} ${thDate(x.next_date)} (${rel})` + (same ? ` และอีก ${same} รายการ` : "");
}

async function recurringList(userid) {
  const d = (await axios.post(`${API_URL}/recurring`, { uname: userid, action: "list" }, { headers: walletHeaders })).data.data;
  const head = `🔁 รายการประจำ · กระเป๋า [${d.wallet.wallet_id}] ${clip(d.wallet.wallet_name || "-", 40)}`;
  const open = { type: "action", action: { type: "uri", label: "🌐 จัดการในเว็บ", uri: LIFF_URL } };
  if (!d.items.length) {
    return {
      messages: [{ type: "text", text: `${head}
ยังไม่มีรายการประจำ

ตั้งได้ในหน้าเว็บ ที่การ์ด "รายการประจำ" เช่น ค่าเช่า ค่าเน็ต เงินเดือน ระบบจะบันทึกให้เองทุกเดือน` }],
      quickReply: { items: [open] },
    };
  }
  const lines = d.items.map((x) => `${x.category.icon} ${clip(x.note, 40)} ${fmtMoney(x.exvalue)}
    ทุกวันที่ ${x.day} · ` +
    (x.paused ? "⏸ หยุดชั่วคราว" : x.ended ? "✅ สิ้นสุดแล้ว"
      : `ครั้งถัดไป ${thDate(x.next_date)}` + (x.end_date ? ` · ถึง ${thDateY(x.end_date)}` : "")) +
    (x.notify || x.ended ? "" : " · 🔕 ไม่แจ้ง"));
  const next = recurringNext(d.items, d.wallet.timezone);
  return {
    messages: [{ type: "text", text: clip(`${head}${next ? `\n${next}` : ""}\n\n${lines.join("\n")}\n\nเพิ่ม แก้ไข หรือหยุดชั่วคราวได้ในหน้าเว็บ`, 4900) }],
    quickReply: { items: [open] },
  };
}

// ---------- "แท็ก" / "แท็ก รถ" (backend /api/tags, components/tags.js)
// -> { tag: null } (list), { tag: "รถ" } or null when not a tag command
function tagCommand(text) {
  const m = /^(?:แท็ก|แทก|tags?)(?:\s+@?(\S+))?$/i.exec(String(text || "").trim());
  return m ? { tag: m[1] || null } : null;
}
const thMonthY = (ym) => `${TH_MONTHS[Number(ym.slice(5, 7)) - 1]} ${String((Number(ym.slice(0, 4)) + 543) % 100).padStart(2, "0")}`;

async function tagReply(userid, tag) {
  const d = (await axios.post(`${API_URL}/tags`, { uname: userid, ...(tag ? { tag } : {}) }, { headers: walletHeaders })).data.data;
  const head = `กระเป๋า [${d.wallet.wallet_id}] ${clip(d.wallet.wallet_name || "-", 40)}`;
  const open = { type: "action", action: { type: "uri", label: "🌐 ดูในเว็บ", uri: LIFF_URL } };
  const how = "ใส่ @ชื่อแท็ก ในโน้ต เช่น -1500 น้ำมัน @รถ แล้วพิมพ์ \"แท็ก รถ\" เพื่อดูยอดรวม";
  if (!tag) {
    if (!d.tags.length) {
      return { messages: [{ type: "text", text: `🏷️ แท็ก · ${head}\nยังไม่มีแท็ก\n\n${how}` }], quickReply: { items: [open] } };
    }
    const lines = d.tags.slice(0, 30).map((x) => x.count
      ? `@${x.tag}  ${fmtMoney(x.expense + x.income)} · ${x.count} รายการ · ล่าสุด ${thDateY(x.last)}`
      : `@${x.tag}  (มีในรายการประจำ ยังไม่มีรายการ)`);
    const more = d.tags.length > 30 ? `\n…และอีก ${d.tags.length - 30} แท็ก` : "";
    const buttons = d.tags.slice(0, 12).map((x) => ({ type: "action", action: { type: "message", label: clip(`🏷️ ${x.tag}`, 20), text: `แท็ก ${x.tag}` } }));
    return {
      messages: [{ type: "text", text: clip(`🏷️ แท็ก · ${head}\n\n${lines.join("\n")}${more}\n\nกดปุ่มด้านล่างเพื่อดูยอดของแท็ก`, 4900) }],
      quickReply: { items: [...buttons, open] },
    };
  }
  const x = d.summary;
  if (!x.count) {
    return { messages: [{ type: "text", text: `🏷️ @${x.tag} · ${head}\nยังไม่มีรายการในแท็กนี้\n\n${how}` }], quickReply: { items: [open] } };
  }
  const lines = [
    `🏷️ @${x.tag} · ${head}`,
    `เดือนนี้: ${fmtMoney(x.month.expense)} (${x.month.count} รายการ)`,
    `ทั้งหมด: ${fmtMoney(x.expense)} (${x.count} รายการ ตั้งแต่ ${thDateY(x.first)})`,
    ...(x.income ? [`รายรับในแท็ก: ${fmtMoney(x.income)}`] : []),
    "",
    "แยกตามหมวด",
    ...x.by_category.slice(0, 12).map((c) => `${c.category.icon} ${c.category.label}  ${fmtMoney(c.total)} (${c.count})`),
    "",
    "รายเดือน",
    ...x.by_month.slice(0, 6).map((m) => `${thMonthY(m.month)}  ${fmtMoney(m.expense + m.income)} (${m.count})`),
    ...(x.by_month.length > 6 ? [`…ดูเดือนก่อนหน้าได้ในเว็บ`] : []),
  ];
  return { messages: [{ type: "text", text: clip(lines.join("\n"), 4900) }], quickReply: { items: [open] } };
}

// ---------- "วันนี้" / "เมื่อวาน" / "เดือนนี้" (backend components/period.js)
const PERIOD_WORDS = {
  "วันนี้": "today", "ยอดวันนี้": "today", today: "today",
  "เมื่อวาน": "yesterday", "ยอดเมื่อวาน": "yesterday", yesterday: "yesterday",
  "เดือนนี้": "month", "ยอดเดือนนี้": "month", month: "month", "this month": "month",
};
const PERIOD_TITLE = { today: "📆 ยอดวันนี้", yesterday: "⏪ ยอดเมื่อวาน", month: "🗓️ ยอดเดือนนี้" };

function periodQuickReply() {
  const msg = (label, text) => ({ type: "action", action: { type: "message", label, text } });
  const rest = defaultQuickReply().items.filter((i) => !["วันนี้", "เดือนนี้"].includes(i.action.text));
  return { items: [msg("📆 วันนี้", "วันนี้"), msg("⏪ เมื่อวาน", "เมื่อวาน"), msg("🗓️ เดือนนี้", "เดือนนี้"), ...rest] };
}

const small = (text, color = "#77766f") => ({ type: "text", text, size: "xs", color, wrap: true });

function periodCard(d) {
  const isMonth = d.period === "month";
  const when = isMonth
    ? `${d.day > 1 ? "1–" : ""}${d.day} ${TH_MONTHS[Number(d.start.slice(5, 7)) - 1]} ${d.start.slice(0, 4)}`
    : `${thDate(d.start)} ${d.start.slice(0, 4)}`;
  const walletName = `[${d.wallet.wallet_id}] ${d.wallet.wallet_name || "-"}`;
  const money = (v, color) => ({ type: "text", text: fmtMoney(v), size: "sm", align: "end", color, weight: "bold" });
  const line = (label, v, color) => ({ type: "box", layout: "horizontal", contents: [
    { type: "text", text: label, size: "sm", color: "#52514e", flex: 0 }, money(v, color)] });
  const body = [
    { type: "text", text: PERIOD_TITLE[d.period], weight: "bold", size: "md", color: "#0b0b0b" },
    small(`${when} · กระเป๋า ${clip(walletName, 40)}`),
    { type: "separator", margin: "md" },
  ];
  if (!d.count) {
    body.push({ type: "text", text: isMonth ? "เดือนนี้ยังไม่มีรายการ" : d.period === "today" ? "วันนี้ยังไม่มีรายการ" : "เมื่อวานไม่มีรายการ",
      size: "sm", color: "#52514e", margin: "md", wrap: true });
  } else {
    body.push({ type: "box", layout: "vertical", spacing: "xs", margin: "md", contents: [
      line("จ่าย", d.expense, "#d03b3b"), line("รับ", d.income, "#256abf"), line("สุทธิ", d.balance, "#0b0b0b"),
    ] });
    if (isMonth && d.prev) {
      const now = -d.expense;
      const before = -d.prev.expense;
      const pm = TH_MONTHS[Number(d.prev.start.slice(5, 7)) - 1];
      const last = moment.utc(d.prev.end).subtract(1, "day").date();
      const span = `${last > 1 ? "1–" : ""}${last} ${pm}`;
      const diff = Math.round(((now - before) / before) * 100);
      const txt = before > 0
        ? `เทียบ ${span} จ่าย ${fmtMoney(before, false)} · เดือนนี้${diff === 0 ? "พอ ๆ กัน"
          : diff >= 900 ? `มากกว่า ${Math.round(now / before).toLocaleString("en-US")} เท่า` // 10x or more reads better than "12345%"
            : `${diff > 0 ? "มากกว่า" : "น้อยกว่า"} ${Math.abs(diff)}%`}`
        : `${span} ไม่มีรายจ่าย`;
      body.push(small(txt));
    }
    if (d.top && d.top.length) {
      body.push({ type: "separator", margin: "md" });
      const budgets = new Map((d.budgets || []).map((b) => [b.key, b]));
      body.push({ type: "box", layout: "vertical", spacing: "xs", margin: "md", contents: d.top.map((c) => {
        const b = budgets.get(c.key);
        return { type: "box", layout: "horizontal", contents: [
          { type: "text", text: clip(`${c.icon} ${c.label}${b ? ` · งบ ${b.pct}%` : ""}`, 40), size: "sm", color: b && b.pct > 100 ? "#d03b3b" : "#0b0b0b", flex: 3 },
          { type: "text", text: fmtMoney(c.total), size: "sm", align: "end", color: "#0b0b0b", flex: 2 },
        ] };
      }) });
    }
    // Newest records: the time on a day card, the date on the month card
    // (an older backend sends no month list: the count alone, as before)
    if (d.recent && d.recent.length) {
      body.push({ type: "separator", margin: "md" });
      body.push(small(`${d.count} รายการ${d.count > d.recent.length ? ` (ล่าสุด ${d.recent.length})` : ""}`, "#52514e"));
      body.push({ type: "box", layout: "vertical", spacing: "xs", contents: d.recent.map((r) => ({
        type: "box", layout: "horizontal", contents: [
          { type: "text", text: `${isMonth && r.date ? thDate(r.date) : r.time} ${clip(r.note || "-", 30)}`, size: "xs", color: "#52514e", flex: 3 },
          { type: "text", text: fmtMoney(r.exvalue), size: "xs", align: "end", color: Number(r.exvalue) > 0 ? "#256abf" : "#d03b3b", flex: 2 },
        ] })) });
    } else if (isMonth) {
      body.push(small(`${d.count} รายการ`));
    }
  }
  const alt = d.count
    ? `${PERIOD_TITLE[d.period]} ${when}: จ่าย ${fmtMoney(d.expense)} รับ ${fmtMoney(d.income)}`
    : `${PERIOD_TITLE[d.period]} ${when}: ยังไม่มีรายการ`;
  return {
    type: "flex", altText: clip(alt, 400),
    contents: {
      type: "bubble", size: "kilo",
      body: { type: "box", layout: "vertical", spacing: "sm", paddingAll: "16px", contents: body },
      footer: { type: "box", layout: "vertical", paddingAll: "8px", contents: [
        { type: "button", style: "secondary", height: "sm", action: { type: "uri", label: "🌐 ดูละเอียดในเว็บ", uri: LIFF_URL } },
      ] },
    },
  };
}

async function periodReply(userid, period) {
  const d = (await axios.post(`${API_URL}/period`, { uname: userid, period }, { headers: walletHeaders })).data.data;
  return { messages: [periodCard(d)], quickReply: periodQuickReply() };
}

// "ยกเลิก <note>" on the 07:00 message: delete that record (only records the
// recurring run made; the backend checks).
async function recurringUndo(userid, p, headers) {
  const made = parseInt(p.get("t") || "", 36);
  if (!Number.isFinite(made) || Date.now() - made > RECURRING_UNDO_TTL_MS || Date.now() < made - 60000) {
    return "ปุ่มนี้หมดอายุแล้ว (กดได้ภายใน 7 วัน) ลบรายการได้ในหน้าเว็บ";
  }
  const d = (await axios.post(`${API_URL}/recurring`, { uname: userid, action: "undo", id: p.get("id") }, { headers })).data.data;
  return `↩️ ยกเลิกแล้ว: ${clip(d.note, 60)} ${fmtMoney(d.exvalue)} (${thDate(d.date)})\nรายการประจำยังอยู่ เดือนหน้าจะบันทึกตามปกติ`;
}
// "Delete" moves the wallet to the trash (restorable for 30 days, then the
// backend purges it). A delete-wallet button carries the wallet id, a short hash of its name and
// when it was made: it stops working after 10 minutes, and never deletes a
// different wallet that later got the same id or a new name.
const WALLET_DELETE_TTL_MS = 10 * 60 * 1000;
const nameHash = (name) => crypto.createHash("sha256").update(String(name || "")).digest("hex").slice(0, 10);

function walletDeleteConfirm(d) {
  const t = Date.now().toString(36);
  const what = d.records > 0
    ? `(มี ${Number(d.records).toLocaleString("en-US")} รายการ)`
    : "(ยังไม่มีรายการ)";
  return {
    messages: [{
      type: "template",
      altText: "ยืนยันการลบกระเป๋า",
      template: {
        type: "confirm",
        text: `ลบกระเป๋า [${d.wallet_id}] ${clip(d.wallet_name || "-", 40)} ${what} ใช่ไหม?\nจะย้ายไปถังขยะ กู้คืนได้ภายใน ${d.trash_days || 30} วัน`,
        actions: [
          { type: "postback", label: "ลบ", data: `a=wdelok&id=${d.wallet_id}&h=${nameHash(d.wallet_name)}&t=${t}`, displayText: "ยืนยันลบกระเป๋า" },
          { type: "postback", label: "ยกเลิก", data: `a=wcancel&id=${d.wallet_id}`, displayText: "ยกเลิก" },
        ],
      },
    }],
  };
}

async function walletDeleteConfirmed(userid, p) {
  const id = p.get("id");
  const made = parseInt(p.get("t") || "", 36);
  if (!Number.isFinite(made) || Date.now() - made > WALLET_DELETE_TTL_MS || Date.now() < made - 60000) {
    return "ปุ่มนี้หมดอายุแล้ว พิมพ์ \"delete wallet\" ใหม่อีกครั้ง";
  }
  const info = (await axios.post(`${API_URL}/manageWallet`, { uname: userid, action: "info", wallet_id: id }, { headers: walletHeaders })).data.data;
  if (nameHash(info.wallet_name) !== p.get("h")) {
    return "ไม่พบกระเป๋านี้แล้ว (อาจถูกลบหรือเปลี่ยนชื่อไปแล้ว)";
  }
  if (info.wallets < 2) {
    return `ลบ [${info.wallet_id}] ${clip(info.wallet_name || "-", 60)} ไม่ได้ เพราะเป็นกระเป๋าเดียวที่มี`;
  }
  const r = await axios.post(`${API_URL}/manageWallet`, { uname: userid, action: "delete", wallet_id: id, wallet_name: info.wallet_name }, { headers: walletHeaders });
  const d = r.data.data;
  return `🗑️ ย้ายกระเป๋า [${d.wallet_id}] ${clip(d.wallet_name || "-", 60)} ไปถังขยะแล้ว\n` +
    `กู้คืนได้ภายใน ${d.trash_days} วัน พิมพ์ "กู้กระเป๋า"` +
    (d.current ? `\nตอนนี้ใช้กระเป๋า [${d.current.wallet_id}] ${clip(d.current.wallet_name || "-", 60)}` : "");
}

// Quick-reply labels: at most 20 characters. Count UTF-16 units (stricter
// than code points) and never cut an emoji in half.
function labelClip(t, max = 20) {
  let out = "";
  for (const ch of Array.from(String(t))) {
    if ((out + ch).length > max - 1) return out + "…";
    out += ch;
  }
  return out;
}

// "restore wallet" / "กู้กระเป๋า": the trash, one button per wallet (max 13).
async function walletTrashList(userid) {
  const d = (await axios.post(`${API_URL}/manageWallet`, { uname: userid, action: "trash" }, { headers: walletHeaders })).data.data;
  if (!d.trash.length) return "ถังขยะว่าง ไม่มีกระเป๋าที่ลบไว้";
  const lines = d.trash.map((w) => `[${w.wallet_id}] ${clip(w.wallet_name || "-", 40)} · ${Number(w.records).toLocaleString("en-US")} รายการ · ${w.days_left > 0 ? `เหลือ ${w.days_left} วัน` : "จะลบถาวรคืนนี้"}`);
  return {
    messages: [{ type: "text", text: `🗑️ ถังขยะ (ลบถาวรเมื่อครบ ${d.trash_days} วัน)\n${lines.join("\n")}\n\nกดปุ่มด้านล่างเพื่อกู้คืน 👇` }],
    quickReply: {
      items: d.trash.slice(0, 13).map((w) => ({
        type: "action",
        action: {
          type: "postback",
          label: labelClip(`♻️ [${w.wallet_id}] ${w.wallet_name || ""}`),
          data: `a=wrestore&id=${w.wallet_id}`,
          displayText: `กู้คืนกระเป๋า [${w.wallet_id}]`,
        },
      })),
    },
  };
}

// Buttons on the card. Who pressed it comes from the signed event, so a
// forwarded or old card can never touch someone else's record (the backend
// also checks that the record belongs to this user).
async function handle_postback(ev) {
  const userid = ev.source && ev.source.userId;
  const p = new URLSearchParams(String(ev.postback.data || ""));
  const action = p.get("a");
  const id = p.get("id");
  if (!userid || !/^\d{1,15}$/.test(id || "")) {
    return "This button is no longer valid.";
  }
  const headers = { "Content-Type": "application/json", "x-api-key": API_KEY };
  console.log("postback:", action, "user:", "…" + String(userid).slice(-6));

  try {
    if (action === "cat") {
      const kind = p.get("k") === "i" ? "income" : "expense";
      const cats = (await getCategories()).filter((c) => c.kind === kind).slice(0, 13);
      return {
        messages: [{ type: "text", text: "เลือกหมวดใหม่สำหรับรายการนี้ 👇" }],
        quickReply: {
          items: cats.map((c) => ({
            type: "action",
            action: {
              type: "postback",
              label: clip(`${c.icon} ${c.label}`, 20),
              data: `a=setcat&id=${id}&c=${c.key}`,
              displayText: `หมวด: ${c.icon} ${c.label}`,
            },
          })),
        },
      };
    }

    if (action === "setcat") {
      const r = await axios.post(`${API_URL}/setCategory`, { uname: userid, id, category: p.get("c") }, { headers });
      const d = r.data.data;
      return `✅ เปลี่ยนหมวดเป็น ${d.category.icon} ${d.category.label} แล้ว\n"${clip(d.note, 60)}" ครั้งต่อไปจะใช้หมวดนี้ให้อัตโนมัติ` +
        (d.budget ? `\n\n${budgetText(d.budget)}` : "");
    }

    if (action === "del") {
      return {
        messages: [{
          type: "template",
          altText: "ยืนยันการลบรายการ",
          template: {
            type: "confirm",
            text: "ลบรายการนี้ใช่ไหม? ลบแล้วกู้คืนไม่ได้",
            actions: [
              { type: "postback", label: "ลบ", data: `a=delok&id=${id}`, displayText: "ยืนยันลบ" },
              { type: "postback", label: "ยกเลิก", data: `a=cancel&id=${id}`, displayText: "ยกเลิก" },
            ],
          },
        }],
      };
    }

    if (action === "delok") {
      const r = await axios.post(`${API_URL}/deleteRecord`, { uname: userid, id }, { headers });
      const d = r.data.data;
      return `🗑️ ลบแล้ว: ${fmtMoney(d.exvalue)} ${clip(d.note, 60)} (${d.datetime})`;
    }

    if (action === "cancel") {
      return "ไม่ได้ลบ 👍";
    }

    if (action === "wdelok") {
      return await walletDeleteConfirmed(userid, p);
    }

    if (action === "nospend") {
      await axios.post(`${API_URL}/summarySetting`, { uname: userid, kind: "nospend" }, { headers });
      return "รับทราบ 👍 วันนี้จะไม่เตือนแล้ว";
    }

    if (action === "wrestore") {
      const r = await axios.post(`${API_URL}/manageWallet`, { uname: userid, action: "restore", wallet_id: id }, { headers });
      const d = r.data.data;
      return `♻️ กู้คืนกระเป๋า [${d.wallet_id}] ${clip(d.wallet_name || "-", 60)} แล้ว\nพิมพ์ "wallet ${d.wallet_id}" เพื่อสลับไปใช้`;
    }

    if (action === "wcancel") {
      return "ไม่ได้ลบกระเป๋า 👍";
    }

    if (action === "recundo") {
      return await recurringUndo(userid, p, headers);
    }
  } catch (error) {
    const status = error && error.response && error.response.status;
    if (status === 404 && action === "wrestore") {
      return "ไม่พบกระเป๋านี้ในถังขยะแล้ว (อาจกู้คืนหรือลบถาวรไปแล้ว)";
    }
    if (status === 404 && action === "wdelok") {
      return "ไม่พบกระเป๋านี้แล้ว (อาจถูกลบไปแล้ว)";
    }
    if (status === 409 && action === "wdelok") {
      return "ลบไม่ได้ เพราะเป็นกระเป๋าเดียวที่มี";
    }
    if (status === 404 && action === "recundo") {
      return "ไม่พบรายการนี้แล้ว (อาจยกเลิกหรือลบไปแล้ว)";
    }
    if (status === 404) {
      return "ไม่พบรายการนี้แล้ว (อาจถูกลบไปแล้ว)";
    }
    return apiErrorMessage(error);
  }
  return "This button is no longer valid.";
}
