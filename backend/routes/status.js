'use strict';
const router = require('express').Router();
const { getStatus: getBinlogStatus } = require('../src/binlog');
const { getStats, isOffline, getCooldownEndAt, resetCooldown } = require('../src/processor');
const { getConnectedCount }          = require('../src/websocket');
const config                         = require('../src/config');
const { query }                      = require('../src/db');
const { localQuery }                 = require('../src/localdb');

router.get('/', async (_req, res) => {
  const binlog = getBinlogStatus();
  const stats  = getStats();
  const cfg    = config.get();

  // DB query — retorna degradado en lugar de 500 si la BD no está disponible
  let counts = { pendiente: 0, ok: 0, error: 0, hoy: 0 };
  let dbStatus = 'error';

  try {
    const [rows] = await query(`
      SELECT
        SUM(sincronizado = 0) AS pendiente,
        SUM(sincronizado = 1) AS ok,
        SUM(sincronizado = 2) AS error,
        SUM(sincronizado = 1 AND DATE(CONVERT_TZ(fecha_cambio, '+00:00', '-06:00')) = CURDATE()) AS hoy
      FROM Cambios
    `);
    const r = rows[0] || {};
    counts = {
      pendiente: Number(r.pendiente || 0),
      ok:        Number(r.ok        || 0),
      error:     Number(r.error     || 0),
      hoy:       Number(r.hoy       || 0),
    };
    dbStatus = 'connected';
  } catch (dbErr) {
    console.error('[STATUS] DB error:', dbErr.message);
  }

  let lastWebhookAt = null;
  let lastLatency   = null;
  try {
    const [webhookRows] = await localQuery('SELECT fecha_recepcion FROM webhook_logs ORDER BY id DESC LIMIT 1');
    if (webhookRows.length > 0) {
      lastWebhookAt = webhookRows[0].fecha_recepcion;
    }
  } catch (err) {
    console.error('[STATUS] Error fetching last webhook:', err.message);
  }

  try {
    const [historyRows] = await localQuery('SELECT latency_ms FROM sync_history WHERE latency_ms IS NOT NULL ORDER BY id DESC LIMIT 1');
    if (historyRows.length > 0) {
      lastLatency = historyRows[0].latency_ms;
    }
  } catch (err) {
    console.error('[STATUS] Error fetching last latency:', err.message);
  }

  // Siempre devuelve 200 (el frontend detecta db:'error' y lo muestra)
  res.json({
    ok:  true,
    db:  dbStatus,
    worker: {
      paused:     cfg.paused,
      binlog:     binlog.connected ? 'connected' : 'disconnected',
      binlogHost: `${process.env.MYSQL_HOST || 'localhost'}:${process.env.MYSQL_PORT || 3306}`,
      startedAt:  binlog.startedAt,
      lastEvent:  binlog.lastEventAt,
      wsClients:  getConnectedCount(),
      lastWebhookAt,
      lastLatency,
      isOffline: isOffline(),
      cooldownEndAt: getCooldownEndAt(),
    },
    counts,
    runtime: stats,
  });
});

router.get('/schema/:table', async (req, res) => {
  try {
    const [rows] = await query(`SHOW COLUMNS FROM ${req.params.table}`);
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/debug-swagger', async (req, res) => {
  const https = require('https');
  https.get('https://apidev.ventaruta.net/docs/api-docs.json', (apiRes) => {
    let data = '';
    apiRes.on('data', chunk => data += chunk);
    apiRes.on('end', () => {
      try {
        const json = JSON.parse(data);
        const postProduct = json.paths['/api/v1/product']?.post;
        res.json(postProduct?.parameters || { error: 'Not found' });
      } catch(e) { res.json({ error: e.message }); }
    });
  }).on('error', err => res.json({ error: err.message }));
});

router.get('/debug-cambios', async (req, res) => {
  try {
    const [rows] = await query('SELECT * FROM Cambios ORDER BY id DESC LIMIT 20');
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/debug-api-test', async (req, res) => {
  const axios = require('axios');
  const token = require('../src/config').get().psToken || process.env.PS_TOKEN;

  const payload = {
    data: [
      {
        SKU: "TEST-001",
        Name: "Test Product",
        BrandId: "BR-10",
        SubBrandId: "SBR-01",
        CategoryId: "CAT-04",
        SubCategoryId: "SCAT-02",
        LineId: "LIN-02",
        BranchId: "BRANCH-001"
      }
    ]
  };

  try {
    const apiRes = await axios.post(`${process.env.PS_BASE_URL}/products`, payload, {
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json'
      }
    });
    res.json({ status: apiRes.status, data: apiRes.data });
  } catch (err) {
    res.json({ error: err.response?.data || err.message, status: err.response?.status });
  }
});

// Rutas de catálogo PowerSales — nombres correctos según Swagger
const PS_CATALOG_ENDPOINTS = {
  'brands':              'brand',
  'categories':          'categories',
  'lines':               'productlines',
  'sub-brands':          'sub-brands',
  'sub-categories':      'sub-categories',
  'branches':            'branches',
  'warehouse':           'warehouse',
  'warehouseinventory':  'warehouseinventory',
};

Object.entries(PS_CATALOG_ENDPOINTS).forEach(([alias, psPath]) => {
  router.get(`/ps-${alias}`, async (req, res) => {
    try {
      const ps = require('../src/powersales');
      const r = await ps.get(`/${psPath}`);
      res.json(r.data);
    } catch(err) {
      res.json({ error: err.response?.data || err.message, status: err.response?.status });
    }
  });
});

router.post('/clear-cooldown', (req, res) => {
  try {
    resetCooldown();
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
