// Vercel Serverless Function（Node.js runtime）
// Web Standard fetch 入口。vercel.json 把 /manifest.json 等路径 rewrite 到
// /api/index?__path=/manifest.json —— 这里把 __path 还原成原始 pathname，
// 再把干净的 Request 交给 src/handler 统一分发，业务代码零改动。
import { handleRequest } from '../src/handler/index.js';

export default {
  async fetch(request) {
    const url = new URL(request.url);
    const originalPath = url.searchParams.get('__path');
    if (originalPath) {
      // 只取 pathname，丢弃 __path 参数；保留其余 query（如 cfg）
      const clean = new URL(url.toString());
      clean.pathname = originalPath;
      clean.searchParams.delete('__path');
      request = new Request(clean.toString(), request);
    }
    return handleRequest(request);
  },
};
