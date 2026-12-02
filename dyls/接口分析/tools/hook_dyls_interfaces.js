/*
 * 电影猎手 / 555电影 旧版 IPA 接口抓取脚本
 *
 * 目标 IPA 已注入 FridaGadget（127.0.0.1:27042，on_load: wait），
 * 本脚本用于 dump App 运行时真实使用的接口、域名配置、解密后的数据。
 *
 * 使用方法（在能运行该 IPA 的 iOS 设备/环境上）：
 *   frida -H 127.0.0.1:27042 -l hook_dyls_interfaces.js -f com.recording.fuelCalculation
 * 或者在 App 已运行时：
 *   frida -H 127.0.0.1:27042 -l hook_dyls_interfaces.js com.recording.fuelCalculation
 *
 * 输出：所有请求 URL / 请求头 / body、domain_v3.json 解密结果、AES/RSA 解密明文。
 */

(function () {
  'use strict';

  var TAG = '[DYLS-IFACE]';
  function log() {
    var args = Array.prototype.slice.call(arguments);
    console.log(TAG, args.join(' '));
  }

  function tryObjC(clsName, methods, handler) {
    try {
      var cls = ObjC.classes[clsName];
      if (!cls) { log('class not found:', clsName); return; }
      methods.forEach(function (m) {
        var meth = cls[m];
        if (!meth) { log('  method not found:', clsName, m); return; }
        try {
          Interceptor.attach(meth.implementation, handler(m));
          log('hooked', clsName + '.' + m);
        } catch (e) { log('  attach fail', clsName + '.' + m, e.message); }
      });
    } catch (e) { log('class error', clsName, e.message); }
  }

  function ns2str(o) {
    try { return o ? ObjC.Object(o).toString() : '(null)'; } catch (e) { return String(o); }
  }

  // ---------- 1. Hook NSURLRequest 初始化：抓取所有原始请求 URL ----------
  ['URLWithString:', 'requestWithURL:'].forEach(function (sel) {
    tryObjC('NSURLRequest', [sel], function (m) {
      return function (args) {
        log('NSURLRequest.' + m + ' ->', ns2str(args[2]));
      };
    });
  });
  tryObjC('NSMutableURLRequest', ['requestWithURL:', 'URLWithString:'], function (m) {
    return function (args) {
      log('NSMutableURLRequest.' + m + ' ->', ns2str(args[2]));
    };
  });

  // ---------- 2. Hook Alamofire / URLSession dataTask：抓最终请求 ----------
  tryObjC('NSURLSession', ['dataTaskWithRequest:', 'dataTaskWithURL:'], function (m) {
    return function (args) {
      var target = (m === 'dataTaskWithRequest:') ? args[2] : args[2];
      log('NSURLSession.' + m + ' ->', ns2str(target));
      if (target && m === 'dataTaskWithRequest:') {
        try {
          var req = ObjC.Object(target);
          log('   URL=', req.URL().absoluteString().toString());
          log('   headers=', req.allHTTPHeaderFields().toString());
          log('   method=', req.HTTPMethod().toString());
          var body = req.HTTPBody();
          if (body && body.length() > 0) log('   body=', body.toString());
        } catch (e) {}
      }
    };
  });

  // ---------- 3. 关键：dump 解密函数的返回值（app/config 明文在此） ----------
  // 正确用法：Interceptor.attach(impl, {onEnter, onLeave})，onLeave 拿返回值。
  // 覆盖 ObjC 类 + Swift 类（Swift 方法可能不在 NSObject 上，故多类尝试）。
  function hookDecrypt(clsName, methods) {
    var cls;
    try { cls = ObjC.classes[clsName]; } catch (e) { return; }
    if (!cls) { return; }
    methods.forEach(function (m) {
      var meth = cls[m];
      if (!meth) return;
      try {
        Interceptor.attach(meth.implementation, {
          onEnter: function (args) {
            try { this._in = ns2str(args[2]); log(m + ' INPUT :', this._in.substring(0, 300)); }
            catch (e) {}
          },
          onLeave: function (retval) {
            try {
              var out = ns2str(retval);
              log(m + ' OUTPUT:', out.substring(0, 3000));
              // 若是 JSON / 域名，整段打印
              if (out.indexOf('{') >= 0 || out.indexOf('http') >= 0) {
                log(m + ' ★PLAINTEXT★:', out.substring(0, 8000));
              }
            } catch (e) {}
          }
        });
        log('hooked(decrypt)', clsName + '.' + m);
      } catch (e) { log('  attach fail', clsName + '.' + m, e.message); }
    });
  }
  ['NSObject', 'NSString', 'NSData'].forEach(function (c) {
    hookDecrypt(c, ['decryptData:', 'decryptString:', 'decryptStringByRsa:',
                    'MIUAESDecrypt:', 'MIUAESDecrypt:mode:key:keySize:iv:padding:',
                    'AES256EncryptWithKey:', 'decryptStringWithKey:']);
  });

  // ---------- 4. Hook domain_v3.json 的加载：拿到原始加密配置 ----------
  tryObjC('NSString', ['stringWithContentsOfURL:encoding:error:', 'stringWithContentsOfURL:usedEncoding:error:'], function (m) {
    return function (args) {
      var url = ns2str(args[2]);
      if (url.indexOf('domain') >= 0 || url.indexOf('mdisk') >= 0 || url.indexOf('json') >= 0) {
        log('NSString load config URL:', url);
      }
    };
  });

  // ---------- 5. 打印已存在的 NSURLRequest 里的关键请求头 ----------
  tryObjC('NSMutableURLRequest', ['setValue:forHTTPHeaderField:'], function (m) {
    return function (args) {
      var h = ns2str(args[3]);
      if (/X-Client|encrypt|Setting|Version/i.test(h)) {
        log('header set:', h, '=', ns2str(args[2]));
      }
    };
  });

  log('=== hook installed. domain key = 635a580fcb5dc6e60caa39c31a7bde48 ===');
  log('=== 打开 App 的影片列表并点击播放，即可看到完整接口 ===');
})();
