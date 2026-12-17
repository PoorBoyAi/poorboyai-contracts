// Derive PBToken constructor args two independent ways and cross-check:
// (1) decode the factory createToken tx input; creator = tx sender (factory
//     passes msg.sender as _creator). (2) read the token's public getters.
// All values are public on-chain metadata. Output: encoded args -> token-ctor-args.txt
import { ethers } from 'ethers';
import fs from 'node:fs';

const RPC = 'https://mainnet.base.org';
const provider = new ethers.JsonRpcProvider(RPC);
const FACTORY = '0x57cd2b67e266945a028f013a60dcaf7e66a67a7d';
const TOKEN = '0xfaecc885ab4a4604ac0d751bc911276d58276b44';
const CREATE_TX = '0x7e9de7231c42eef51a015a2362d9fdf1d441a3d3b9feeae20ddcdd0ccf89f763';

const factoryAbi = ['function createToken(string,string,string,string,string,string,string) payable returns (address)'];
const iface = new ethers.Interface(factoryAbi);
const tx = await provider.getTransaction(CREATE_TX);
if (!tx) throw new Error('create tx not found');
const decoded = iface.decodeFunctionData('createToken', tx.data);
const [name, symbol, description, imageUrl, websiteUrl, twitterUrl, telegramUrl] = decoded;
const creatorFromTx = tx.from;
console.log('from create tx: creator(sender) =', creatorFromTx);
console.log('tx.to == factory:', tx.to.toLowerCase() === FACTORY.toLowerCase());

const tokenAbi = [
  'function name() view returns (string)',
  'function symbol() view returns (string)',
  'function description() view returns (string)',
  'function creator() view returns (address)',
  'function factory() view returns (address)',
  'function imageUrl() view returns (string)',
  'function websiteUrl() view returns (string)',
  'function twitterUrl() view returns (string)',
  'function telegramUrl() view returns (string)',
];
const t = new ethers.Contract(TOKEN, tokenAbi, provider);
const onchain = {
  name: await t.name(), symbol: await t.symbol(), description: await t.description(),
  creator: await t.creator(), factory: await t.factory(),
  imageUrl: await t.imageUrl(), websiteUrl: await t.websiteUrl(),
  twitterUrl: await t.twitterUrl(), telegramUrl: await t.telegramUrl(),
};
console.log('on-chain getters:', JSON.stringify(onchain, null, 1));

const match =
  onchain.name === name && onchain.symbol === symbol && onchain.description === description &&
  onchain.imageUrl === imageUrl && onchain.websiteUrl === websiteUrl &&
  onchain.twitterUrl === twitterUrl && onchain.telegramUrl === telegramUrl &&
  onchain.creator.toLowerCase() === creatorFromTx.toLowerCase() &&
  onchain.factory.toLowerCase() === FACTORY.toLowerCase();
console.log('CROSS-CHECK MATCH:', match);
if (!match) { console.log('MISMATCH — aborting'); process.exit(1); }

const coder = ethers.AbiCoder.defaultAbiCoder();
const encoded = coder.encode(
  ['string', 'string', 'string', 'address', 'string', 'string', 'string', 'string'],
  [name, symbol, description, creatorFromTx, imageUrl, websiteUrl, twitterUrl, telegramUrl]
);
fs.writeFileSync(new URL('./token-ctor-args.txt', import.meta.url), encoded.slice(2));
console.log('encoded ctor args written, hex length:', encoded.length - 2);
