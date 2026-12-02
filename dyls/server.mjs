/** 本地测试服务器（模拟 Vercel 路由） */
import http from 'http';
import handler from './api/index.js';

const port = process.env.PORT || 3000;
http.createServer((req, res) => handler(req, res)).listen(port, () => {
  console.log(`Dyls Stremio Addon 本地服务: http://localhost:${port}/configure`);
});
