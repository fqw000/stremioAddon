// Vercel Node 函数入口：直接复用根目录 index.js 导出的 Express app。
// 保持原有 Node / Express 架构与解密代理实现不变。
module.exports = require('../index.js');
