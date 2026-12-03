/**
 * JPYY · 配置页面交互逻辑
 *
 * 功能：
 * - 收集用户配置
 * - 编码为 base64url
 * - 生成安装 URL
 * - 展示二维码
 *
 * @module public/configure
 */

(function () {
    'use strict';

    // ==========================================
    // 常量
    // ==========================================

    const DEFAULTS = {
        baseDomain: '0996zp.com',
        tmdbProxy: 'tmdb.demojameson.de5.net',
        enableImdb: true,
        enableStream: true,
        enableBanIp: true,
    };

    const ALL_JPYY_CATEGORIES = ['movie', 'series', 'variety', 'anime', 'short'];

    const STREMIO_PROTOCOL = 'stremio://';

    // ==========================================
    // DOM 缓存
    // ==========================================

    const $ = (id) => document.getElementById(id);

    const el = {
        baseDomain: $('baseDomain'),
        tmdbApiKey: $('tmdbApiKey'),
        tmdbProxy: $('tmdbProxy'),
        enableImdb: $('enableImdb'),
        enableStream: $('enableStream'),
        enableBanIp: $('enableBanIp'),
        dbg: $('dbg'),
        logsBtn: $('logsBtn'),
        toggleTmdbKey: $('toggleTmdbKey'),

        generateBtn: $('generateBtn'),
        resetBtn: $('resetBtn'),

        resultCard: $('resultCard'),
        manifestUrl: $('manifestUrl'),
        copyBtn: $('copyBtn'),
        installBtn: $('installBtn'),
        webInstallBtn: $('webInstallBtn'),
        configPreview: $('configPreview'),
        qrcode: $('qrcode'),
    };

    // ==========================================
    // 工具函数
    // ==========================================

    function getBaseUrl() {
        return window.location.origin;
    }

    /**
     * 将配置对象编码为 base64url
     */
    function encodeConfig(config) {
        try {
            const json = JSON.stringify(config);
            const escaped = unescape(encodeURIComponent(json));
            const base64 = btoa(escaped);
            return base64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
        } catch (err) {
            console.error('配置编码失败:', err);
            return '';
        }
    }

    /**
     * 从表单收集配置
     */
    function collectConfig() {
        const config = {};

        const bd = el.baseDomain.value.trim();
        if (bd && bd !== DEFAULTS.baseDomain) {
            config.bd = bd;
        }

        const tk = el.tmdbApiKey.value.trim();
        if (tk) {
            config.tk = tk;
        }

        const tp = el.tmdbProxy.value.trim();
        if (tp && tp !== DEFAULTS.tmdbProxy) {
            config.tmdbProxy = tp;
        }

        const checkedJpyyCats = Array.from(
            document.querySelectorAll('.category-cb:checked')
        ).map(cb => cb.value);

        if (checkedJpyyCats.length > 0 && checkedJpyyCats.length < ALL_JPYY_CATEGORIES.length) {
            config.cats = checkedJpyyCats;
        }
        if (checkedJpyyCats.length === 0) {
            config.cats = [];
        }

        if (!el.enableImdb.checked) {
            config.imdb = false;
        }
        if (!el.enableStream.checked) {
            config.stream = false;
        }
        if (!el.enableBanIp.checked) {
            config.banIp = false;
        }

        // ===== 调试模式 =====
        // 用户标识 uid：所有安装链接都带，日志汇总靠它区分不同用户（同一浏览器稳定）
        config.uid = getOrCreateDebugUid();
        if (el.dbg && el.dbg.checked) {
            config.dbg = true;
        }

        return config;
    }

    // 用户标识：8 位随机值，localStorage 持久化；所有安装链接都带，用于日志汇总区分用户
    function getOrCreateDebugUid() {
        try {
            let uid = localStorage.getItem('jpyy_dbg_uid');
            if (!uid) {
                uid = Math.random().toString(36).slice(2, 10);
                localStorage.setItem('jpyy_dbg_uid', uid);
            }
            return uid;
        } catch (e) {
            return Math.random().toString(36).slice(2, 10);
        }
    }

    /**
     * 构建安装 URL
     */
    function buildUrls(config) {
        const base = getBaseUrl();
        const hasConfig = Object.keys(config).length > 0;

        let manifestUrl = `${base}/manifest.json`;
        if (hasConfig) {
            const encoded = encodeConfig(config);
            manifestUrl += `?cfg=${encoded}`;
        }

        const hostAndPath = manifestUrl.replace(/^https?:\/\//, '');
        const stremioUrl = `${STREMIO_PROTOCOL}${hostAndPath}`;

        return { manifestUrl, stremioUrl, hasConfig };
    }

    // ==========================================
    // Toast 提示
    // ==========================================

    let toastTimer = null;

    function showToast(message, type = 'info') {
        let toast = document.querySelector('.toast');
        if (!toast) {
            toast = document.createElement('div');
            toast.className = 'toast';
            document.body.appendChild(toast);
        }

        toast.textContent = message;
        toast.className = `toast ${type}`;

        void toast.offsetWidth;
        toast.classList.add('show');

        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => {
            toast.classList.remove('show');
        }, 2000);
    }

    // ==========================================
    // 二维码
    // ==========================================

    let qrcodeInstance = null;

    function updateQRCode(url) {
        el.qrcode.innerHTML = '';

        if (typeof QRCode === 'undefined') {
            el.qrcode.textContent = '二维码库加载失败';
            return;
        }

        try {
            qrcodeInstance = new QRCode(el.qrcode, {
                text: url,
                width: 180,
                height: 180,
                colorDark: '#000000',
                colorLight: '#ffffff',
                correctLevel: QRCode.CorrectLevel.M,
            });
        } catch (err) {
            console.error('二维码生成失败:', err);
            el.qrcode.textContent = '二维码生成失败';
        }
    }

    // ==========================================
    // 核心逻辑
    // ==========================================

    function generate() {
        const config = collectConfig();
        const urls = buildUrls(config);

        el.manifestUrl.value = urls.manifestUrl;
        el.installBtn.href = urls.stremioUrl;

        el.configPreview.textContent = JSON.stringify(
            {
                config: Object.keys(config).length === 0 ? '(默认配置)' : config,
                manifest: urls.manifestUrl,
                stremio: urls.stremioUrl,
            },
            null,
            2
        );

        updateQRCode(urls.manifestUrl);
        el.resultCard.classList.add('show');

        setTimeout(() => {
            el.resultCard.scrollIntoView({
                behavior: 'smooth',
                block: 'start',
            });
        }, 100);
    }

    function reset() {
        el.baseDomain.value = '';
        el.tmdbApiKey.value = '';
        el.tmdbApiKey.type = 'password';
        el.tmdbProxy.value = '';
        el.enableImdb.checked = DEFAULTS.enableImdb;
        el.enableStream.checked = DEFAULTS.enableStream;
        el.enableBanIp.checked = DEFAULTS.enableBanIp;

        document.querySelectorAll('.category-cb').forEach(cb => {
            cb.checked = true;
        });

        el.resultCard.classList.remove('show');
        showToast('已重置为默认配置');
    }

    function copyUrl() {
        const url = el.manifestUrl.value;
        if (!url) return;

        const doCopy = () => {
            if (navigator.clipboard && window.isSecureContext) {
                return navigator.clipboard.writeText(url);
            }
            el.manifestUrl.select();
            el.manifestUrl.setSelectionRange(0, 99999);
            document.execCommand('copy');
            return Promise.resolve();
        };

        doCopy()
            .then(() => showToast('✅ 已复制到剪贴板', 'success'))
            .catch((err) => {
                console.error('复制失败:', err);
                showToast('复制失败，请手动选择', 'error');
            });
    }

    function webInstall() {
        const url = el.manifestUrl.value;
        if (!url) return;

        const encoded = encodeURIComponent(url);
        window.open(
            `https://web.stremio.com/#/addons?addon=${encoded}`,
            '_blank'
        );
    }

    function toggleTmdbKey() {
        el.tmdbApiKey.type = el.tmdbApiKey.type === 'password' ? 'text' : 'password';
    }

    // ==========================================
    // 事件绑定
    // ==========================================

    el.generateBtn.addEventListener('click', generate);
    el.resetBtn.addEventListener('click', reset);
    el.copyBtn.addEventListener('click', copyUrl);
    el.webInstallBtn.addEventListener('click', webInstall);
    el.toggleTmdbKey.addEventListener('click', toggleTmdbKey);
    if (el.logsBtn) el.logsBtn.addEventListener('click', () => {
        const config = collectConfig();
        const base = getBaseUrl();
        const qs = Object.keys(config).length ? '?format=html&cfg=' + encodeConfig(config) : '?format=html';
        window.open(base + '/api/logs' + qs, '_blank');
    });

    // 调试入口默认隐藏：连续点击底部访客统计图标 4 次（5 秒内）才显示
    bindVisitorUnlock();

    function bindVisitorUnlock() {
        const badge = $('visitorBadge');
        const entry = $('logsEntry');
        if (!badge || !entry) return;
        let clicks = 0, timer = null;
        badge.addEventListener('click', () => {
            clicks += 1;
            clearTimeout(timer);
            timer = setTimeout(() => { clicks = 0; }, 5000);
            if (clicks >= 4) {
                entry.style.display = '';
                clearTimeout(timer);
                clicks = 0;
            }
        });
    }

    // ===== 输入变化时自动更新（如果结果卡片已显示）=====
    [el.baseDomain, el.tmdbApiKey, el.tmdbProxy, el.enableImdb, el.enableStream, el.enableBanIp]
        .filter(Boolean)
        .forEach((input) => {
            input.addEventListener('change', () => {
                if (el.resultCard.classList.contains('show')) {
                    generate();
                }
            });
        });

    // ===== 类型 checkbox 变化时也更新 =====
    document.querySelectorAll('.category-cb').forEach(cb => {
        cb.addEventListener('change', () => {
            if (el.resultCard.classList.contains('show')) {
                generate();
            }
        });
    });

    // ===== 回车键快捷生成 =====
    [el.baseDomain, el.tmdbApiKey, el.tmdbProxy].filter(Boolean).forEach((input) => {
        input.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                generate();
            }
        });
    });

    // ==========================================
    // 初始化
    // ==========================================

    window.addEventListener('DOMContentLoaded', () => {
        // 从 URL 预填配置（?prefill=xxx）
        const params = new URLSearchParams(location.search);
        const prefill = params.get('prefill');
        if (prefill) {
            try {
                const json = decodeURIComponent(escape(atob(
                    prefill.replace(/-/g, '+').replace(/_/g, '/')
                )));
                const config = JSON.parse(json);

                if (config.bd) el.baseDomain.value = config.bd;
                if (config.tk) el.tmdbApiKey.value = config.tk;
                if (config.tmdbProxy) el.tmdbProxy.value = config.tmdbProxy;
                if (config.imdb === false) el.enableImdb.checked = false;
                if (config.stream === false) el.enableStream.checked = false;
                if (config.banIp === false) el.enableBanIp.checked = false;
                if (Array.isArray(config.cats)) {
                    document.querySelectorAll('.category-cb').forEach(cb => {
                        cb.checked = config.cats.includes(cb.value);
                    });
                }
            } catch (err) {
                console.warn('预填配置解析失败:', err);
            }
        }

        // 如果 URL 带 ?autogen=1，自动生成
        if (params.has('autogen')) {
            generate();
        }
    });
})();
