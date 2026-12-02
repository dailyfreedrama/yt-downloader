/**
 * Validate an exported cookies.txt and print the value for
 * YT_DLP_COOKIES_BASE64.
 *
 *   npm run cookies -- "C:\Users\me\Downloads\www.youtube.com_cookies.txt"
 *
 * Writes the base64 to cookies.base64.txt (next to this project) and
 * prints which YouTube login cookies were found.
 */
const fs = require("fs");
const path = require("path");

const file = process.argv[2];
if (!file) {
    console.error('Usage: npm run cookies -- "<path to cookies.txt>"');
    process.exit(1);
}
if (!fs.existsSync(file)) {
    console.error(`File not found: ${file}`);
    process.exit(1);
}

const text = fs.readFileSync(file, "utf8");
const lines = text.split(/\r?\n/).filter(l => l.trim() && !l.startsWith("#") || l.startsWith("#HttpOnly_"));
const yt = lines
    .map(l => l.replace(/^#HttpOnly_/, "").split("\t"))
    .filter(c => c.length >= 7 && /youtube\.com$/i.test(c[0].replace(/^\./, "")));

if (!/Netscape HTTP Cookie File|^#HttpOnly_|\t/m.test(text) || yt.length === 0) {
    console.error("This does not look like a Netscape-format cookies.txt with youtube.com cookies.");
    console.error('Export again with the "Get cookies.txt LOCALLY" extension while on youtube.com.');
    process.exit(1);
}

const names = new Set(yt.map(c => c[5]));
const login = ["SID", "HSID", "SSID", "APISID", "SAPISID", "__Secure-1PSID", "__Secure-3PSID", "LOGIN_INFO"];
const found = login.filter(n => names.has(n));
const missing = login.filter(n => !names.has(n));

const out = path.resolve(__dirname, "..", "cookies.base64.txt");
fs.writeFileSync(out, Buffer.from(text, "utf8").toString("base64"));

console.log(`youtube.com cookies: ${yt.length}`);
console.log(`login cookies found: ${found.join(", ") || "NONE"}`);
if (missing.length) console.log(`login cookies missing: ${missing.join(", ")}`);
if (!found.length) {
    console.log("\n⚠  Not logged in — sign in to YouTube in that browser window before exporting.");
}
console.log(`\n✅ Base64 written to: ${out}`);
console.log("   Copy its whole content into YT_DLP_COOKIES_BASE64 (one line, no quotes needed).");
console.log("   Delete cookies.base64.txt afterwards — it is your login.");
