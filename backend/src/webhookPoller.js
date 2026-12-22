'use strict';
const os    = require('os');
const axios = require('axios');
const { query }                             = require('./db');
const { getConfig, setConfig, saveWebhookLog, saveFieldMapping, getLocalSyncSummary } = require('./localdb');
const { handleProductUpdate, handleCustomerUpdate, handleOrderInsert } = require('./webhookHandlers');
const { broadcast }                         = require('./websocket');
const { getCentralToken }                   = require('./authMiddleware');

const POLL_INTERVAL_MS = 30_000;
const MAPPING_SYNC_MS  = 24 * 60 * 60 * 1000; // 24h

let _pollTimer      = null;
let _heartbeatTimer = null;
let _mappingTimer   = null;
let _isPolling      = false;
let _currentRunId   = 0;

function buildKey(entidad, claveRegistro) {
  if (entidad === 'articulo') return { SKU: claveRegistro };
  if (entidad === 'cliente')  return { CustomerNumber: claveRegistro };
  return { id: claveRegistro };
}

// Campos que NUNCA se sobreescriben desde maestro — siempre vienen del .env local
const LOCAL_ONLY_FIELDS = ['BranchId'];

function filterLocalFields(mapping) {
  if (!mapping || typeof mapping !== 'object') return mapping;
  const filtered = { ...mapping };
  for (const field of LOCAL_ONLY_FIELDS) delete filtered[field];
  return filtered;
}

async function syncMapping() {
  const centralUrl = process.env.CENTRAL_URL;
  const branchId   = parseInt(process.env.PS_BRANCH_ID);
  const token      = getCentralToken();
  if (!centralUrl || !branchId) return;

  try {
    const res = await axios.get(`${centralUrl}/api/mapeo/branch/${branchId}`, {
      headers: { Authorization: `Bearer ${token}` },
      timeout: 10_000,
    });
    const data = res.data?.data;
    if (!data) return;

    // BranchId se excluye — cada sucursal usa su propio PS_BRANCH_ID del .env
    if (data.articulo)    await saveFieldMapping('articulo',    filterLocalFields(data.articulo));
    if (data.articuloalm) await saveFieldMapping('articuloalm', filterLocalFields(data.articuloalm));
    if (data.cliente)     await saveFieldMapping('cliente',     filterLocalFields(data.cliente));
    if (data.pedido_cabecera) await saveFieldMapping('pedido_cabecera', filterLocalFields(data.pedido_cabecera));
    if (data.pedido_detalle)  await saveFieldMapping('pedido_detalle',  filterLocalFields(data.pedido_detalle));
    if (data.pedido_cabecera_table !== undefined) await setConfig('pedido_cabecera_table', data.pedido_cabecera_table);
    if (data.pedido_detalle_table !== undefined)  await setConfig('pedido_detalle_table',  data.pedido_detalle_table);

    console.log(`[MAPEO SYNC] Mapeo actualizado desde maestro para branch ${branchId} (BranchId preservado local)`);
  } catch (err) {
    console.error('[MAPEO SYNC] Error al sincronizar mapeo:', err.message);
  }
}

async function sendHeartbeat(lastPollId) {
  const centralUrl = process.env.CENTRAL_URL;
  const branchId   = parseInt(process.env.PS_BRANCH_ID);
  const token      = getCentralToken();
  if (!centralUrl || !branchId) return;

  let erpConnected = 0;
  try { await query('SELECT 1'); erpConnected = 1; } catch {}

  const summary = await getLocalSyncSummary().catch(() => ({ sync_ok: 0, sync_error: 0, webhook_ok: 0, webhook_error: 0 }));

  await axios.post(`${centralUrl}/api/branches/heartbeat`, {
    branch_id:     branchId,
    last_poll_id:  lastPollId ?? 0,
    erp_connected: erpConnected,
    version:       process.env.npm_package_version || '1.0',
    hostname:      os.hostname(),
    sync_ok:       summary.sync_ok,
    sync_error:    summary.sync_error,
    webhook_ok:    summary.webhook_ok,
    webhook_error: summary.webhook_error,
  }, {
    headers: { Authorization: `Bearer ${token}` },
    timeout: 5_000,
  }).catch(() => {}); // heartbeat falla silencioso
}

const POLL_TIMEOUT_MS  = 120_000; // Guardián de seguridad: libera _isPolling si una vuelta tarda más de 120s
const POLL_BATCH_SIZE  = 20;      // Lote por vuelta para actualizar progreso/heartbeat frecuentemente

function getWebhookOperationTag(entidad, data) {
  if (entidad === 'articulo') return '[ACTUALIZACIÓN ARTÍCULO]';
  if (entidad === 'cliente')  return '[CREAR/ACTUALIZAR CLIENTE]';
  if (entidad === 'orders') {
    const sId = parseInt(data?.StatusId);
    const sName = String(data?.StatusName || '').toUpperCase().trim();
    if (sId === 11) return '[SOLO COTIZACIÓN -> cbcot/dtcot (StatusId 11)]';
    if (sId === 41) return '[PEDIDO + COTIZACIÓN -> cbpedvta (Distribuido=0, StatusId 41)]';
    if (sId === 38 || sId === 42) return `[PEDIDO LIBERADO -> cbpedvta (Distribuido=1, StatusId ${sId})]`;
    if (sId === 8 || sName.includes('CANCEL')) return '[CANCELACIÓN PEDIDO -> cbpedvta (Estatus=C, StatusId 8)]';
    if (sId === 7 || sName === 'INVOICED') return '[FACTURADO SAT -> cbpedvta (Campos SAT, StatusId 7)]';
    return `[OMITIDO EN PEDIDO -> StatusId ${sId} (${sName || 'N/A'})]`;
  }
  return `[${String(entidad).toUpperCase()}]`;
}

async function pollWebhooks() {
  if (_isPolling) return;
  _isPolling = true;
  const runId = ++_currentRunId;
  let timedOut = false;

  const centralUrl = process.env.CENTRAL_URL;
  const branchId   = parseInt(process.env.PS_BRANCH_ID);
  const token      = getCentralToken();

  if (!centralUrl || !branchId) { _isPolling = false; return; }

  // Guardián: si en 120s la vuelta no termina, abortar el ciclo actual y liberar el lock sin duplicar corridas
  const safetyTimer = setTimeout(() => {
    console.warn('[WEBHOOK POLLER] ⚠ Timeout de seguridad alcanzado (120s), abortando ciclo y liberando lock _isPolling.');
    timedOut = true;
    if (_currentRunId === runId) _isPolling = false;
  }, POLL_TIMEOUT_MS);

  let hasMore = false;

  try {
    let lastId = await getConfig('last_webhook_id', null);

    // Primer arranque de una sucursal nueva: iniciar desde el último ID actual del Maestro
    // para no descargar todo el historial viejo (usar INITIAL_WEBHOOK_SYNC=all en .env si se desea historial)
    if (lastId === null) {
      if (String(process.env.INITIAL_WEBHOOK_SYNC || '').toLowerCase() === 'all') {
        lastId = 0;
      } else {
        const latestRes = await axios.get(`${centralUrl}/api/webhooks/latest-id`, {
          params:  { branch_id: branchId },
          headers: { Authorization: `Bearer ${token}` },
          timeout: 10_000,
        });
        lastId = Number(latestRes.data?.latest_id || 0);
        console.log(`[WEBHOOK POLLER] Primer arranque branch ${branchId}: last_webhook_id inicializado en #${lastId} (sin historial viejo)`);
      }
      await setConfig('last_webhook_id', lastId);
    }

    const res = await axios.get(`${centralUrl}/api/webhooks/pending`, {
      params:  { branch_id: branchId, after_id: lastId, limit: POLL_BATCH_SIZE },
      headers: { Authorization: `Bearer ${token}` },
      timeout: 15_000,
    });

    const records = res.data?.data ?? [];
    let maxId = lastId;
    let processedCount = 0;

    if (records.length > 0) {
      console.log(`[WEBHOOK POLLER] ${records.length} webhook(s) pendiente(s) para branch ${branchId}`);

      for (const rec of records) {
        if (timedOut) {
          console.warn(`[WEBHOOK POLLER] Ciclo #${runId} abortado por timeout en webhook #${rec.id}`);
          break;
        }
        const data = typeof rec.datos === 'string' ? JSON.parse(rec.datos) : rec.datos;
        const opTag = getWebhookOperationTag(rec.entidad, data);
        const displayKey = data?.OrderNumber || data?.SKU || data?.CustomerNumber || rec.clave_registro;
        console.log(`[WEBHOOK POLLER] 🏷️  #${rec.id} (${rec.entidad} / ${displayKey}) → ${opTag}`);
        try {
          const key = buildKey(rec.entidad, rec.clave_registro);
          if      (rec.entidad === 'articulo') await handleProductUpdate(key, data);
          else if (rec.entidad === 'cliente')  await handleCustomerUpdate(key, data);
          else if (rec.entidad === 'orders')   await handleOrderInsert(data);
          else await saveWebhookLog(rec.entidad, rec.clave_registro, data, 2, 'Entidad no soportada en poller');
        } catch (err) {
          console.error(`[WEBHOOK POLLER] Error procesando webhook #${rec.id}:`, err.message);
          await saveWebhookLog(rec.entidad, rec.clave_registro, data, 2, err.message);
        }
        if (rec.id > maxId) {
          maxId = rec.id;
          await setConfig('last_webhook_id', maxId);
        }
        processedCount++;
      }

      if (processedCount > 0) {
        broadcast('webhook_poll', { fetched: processedCount, lastId: maxId });
      }
      hasMore = !timedOut && records.length === POLL_BATCH_SIZE;
    }

    await setConfig('last_poll_at', new Date().toISOString());

    // Heartbeat after every poll cycle (even when no new records)
    await sendHeartbeat(maxId);

  } catch (err) {
    console.error('[WEBHOOK POLLER] Error al contactar maestro:', err.message);
  } finally {
    clearTimeout(safetyTimer);
    if (_currentRunId === runId) _isPolling = false;
  }

  // Si hubo lote completo, continuar rápidamente con el siguiente lote sin esperar 30s
  if (hasMore && _pollTimer) {
    setTimeout(pollWebhooks, 1000);
  }
}

function startWebhookPoller(intervalMs = POLL_INTERVAL_MS) {
  const centralUrl = process.env.CENTRAL_URL;
  const branchId   = process.env.PS_BRANCH_ID;

  if (!centralUrl || !branchId) {
    console.log('[WEBHOOK POLLER] CENTRAL_URL o PS_BRANCH_ID no definidos — poller deshabilitado (modo maestro).');
    return;
  }

  if (_pollTimer)      clearInterval(_pollTimer);
  if (_heartbeatTimer) clearInterval(_heartbeatTimer);
  if (_mappingTimer)   clearInterval(_mappingTimer);

  console.log(`[WEBHOOK POLLER] Iniciado — branch ${branchId}, maestro: ${centralUrl}, intervalo: ${intervalMs}ms`);

  // Sync mapping immediately on start, then every 24h
  syncMapping();
  _mappingTimer = setInterval(syncMapping, MAPPING_SYNC_MS);

  // Poll immediately, then on interval
  pollWebhooks();
  _pollTimer = setInterval(pollWebhooks, intervalMs);
}

function stopWebhookPoller() {
  if (_pollTimer)      { clearInterval(_pollTimer);      _pollTimer      = null; }
  if (_heartbeatTimer) { clearInterval(_heartbeatTimer); _heartbeatTimer = null; }
  if (_mappingTimer)   { clearInterval(_mappingTimer);   _mappingTimer   = null; }
}

module.exports = { startWebhookPoller, stopWebhookPoller, pollWebhooks, getWebhookOperationTag };
