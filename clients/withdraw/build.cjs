const { copyFileSync, mkdirSync, readFileSync, writeFileSync } = require("node:fs");
const { join, resolve } = require("node:path");

const dependency = require.resolve("@solana/web3.js/lib/index.iife.min.js");
const output = resolve(__dirname, "../../target/withdraw-page");
const vendor = join(output, "vendor");
mkdirSync(vendor, { recursive: true });
for (const file of ["styles.css", "withdraw.js", "protocol.mjs"]) {
  copyFileSync(join(__dirname, file), join(output, file));
}
copyFileSync(dependency, join(vendor, "solana-web3.min.js"));
const html = readFileSync(join(__dirname, "index.html"), "utf8");
const libraryUrl = /https:\/\/cdn\.jsdelivr\.net\/npm\/@solana\/web3\.js@[^"]+\/index\.iife\.min\.js/;
writeFileSync(join(output, "index.html"), html.replace(libraryUrl, "./vendor/solana-web3.min.js")
  .replace('href="../faucet/"', 'href="./faucet/"'));
const legacy = join(output, "clients/withdraw");
mkdirSync(legacy, { recursive: true });
writeFileSync(join(legacy, "index.html"),
  '<!doctype html><meta charset="utf-8"><title>Withdraw wGRC</title><meta http-equiv="refresh" content="0; url=../../"><a href="../../">Open the withdrawal page</a>');
const faucet = join(output, "faucet");
mkdirSync(faucet, { recursive: true });
copyFileSync(join(__dirname, "../faucet/faucet.js"), join(faucet, "faucet.js"));
const faucetHtml = readFileSync(join(__dirname, "../faucet/index.html"), "utf8");
writeFileSync(join(faucet, "index.html"), faucetHtml.replace(libraryUrl, "../vendor/solana-web3.min.js")
  .replace('href="../withdraw/styles.css"', 'href="../styles.css"')
  .replace('href="../withdraw/"', 'href="../"'));
const legacyFaucet = join(output, "clients/faucet");
mkdirSync(legacyFaucet, { recursive: true });
writeFileSync(join(legacyFaucet, "index.html"),
  '<!doctype html><meta charset="utf-8"><title>wGRC Faucet</title><meta http-equiv="refresh" content="0; url=../../faucet/"><a href="../../faucet/">Open the faucet</a>');
console.log(output);
