// Surtidor · descarga los precios de carburantes del Ministerio y genera los JSON de data/.
//   node scripts/update.mjs              → descarga del servicio REST oficial
//   node scripts/update.mjs fichero.json → usa un fichero local (pruebas)
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { gunzipSync, brotliDecompressSync } from 'node:zlib';

const FUENTES = [
  'https://energia.serviciosmin.gob.es/ServiciosRESTCarburantes/PreciosCarburantes/EstacionesTerrestres/',
  'https://sedeaplicaciones.minetur.gob.es/ServiciosRESTCarburantes/PreciosCarburantes/EstacionesTerrestres/',
];
const UA = 'Mozilla/5.0 (Surtidor; github.com/mobilityastur/surtidor)';

// Productos: clave interna → nombre del campo del Ministerio (sin "Precio", sin tildes, en minúsculas)
export const PRODUCTOS = {
  g95: 'gasolina 95 e5',
  die: 'gasoleo a',
  g98: 'gasolina 98 e5',
  diep: 'gasoleo premium',
  glp: 'gases licuados del petroleo',
  gnc: 'gas natural comprimido',
  g95p: 'gasolina 95 e5 premium',
  e10: 'gasolina 95 e10',
  g98e10: 'gasolina 98 e10',
  gnl: 'gas natural licuado',
  h2: 'hidrogeno',
  adb: 'adblue',
  hvo: 'diesel renovable',
  gren: 'gasolina renovable',
};
// Productos con estadísticas por provincia (los botones del mapa)
const PRINCIPALES = ['g95', 'die', 'g98', 'diep', 'glp', 'gnc'];
// Sin estos territorios en la referencia nacional: otra fiscalidad (IGIC, IPSI)
const FUERA_REFERENCIA = new Set(['35', '38', '51', '52']);
const DIAS_HISTORICO = 120;
const HEARTBEAT_MIN = 90;

const norm = s => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
const num = s => { if (s == null || s === '') return null; const v = parseFloat(String(s).replace(',', '.')); return Number.isFinite(v) ? v : null; };
const r3 = v => Math.round(v * 1000) / 1000;

async function leerResumenPrevio() {
  try { return JSON.parse(await readFile('data/resumen.json', 'utf8')); } catch { return null; }
}

// Relevo en Fráncfort (repositorio junamar/surtidor-relevo, desplegado en Vercel): el Ministerio solo acepta conexiones
// desde la UE y GitHub Actions está en EE. UU. Se configura con los secretos RELEVO_URL y RELEVO_TOKEN.
async function porRelevo(errores, etagPrevio) {
  const base = (process.env.RELEVO_URL || '').replace(/\/+$/, ''), clave = process.env.RELEVO_TOKEN;
  if (!base || !clave) return null;
  for (let intento = 1; intento <= 2; intento++) {
    try {
      const headers = { Authorization: `Bearer ${clave}` };
      if (etagPrevio) headers['If-None-Match'] = etagPrevio;
      const res = await fetch(`${base}/api/ministerio?ruta=EstacionesTerrestres/&limpio=1&comp=br`, {
        headers, signal: AbortSignal.timeout(70_000),
      });
      const avisos = res.headers.get('x-errores');
      if (avisos) console.warn(`Aviso relevo: ${avisos}`);
      if (res.status === 304) {
        const origen = res.headers.get('x-origen') || 'relevo';
        console.log(`Sin cambios en el Ministerio (${origen}, HTTP 304)`);
        return { sinCambios: true, etag: res.headers.get('etag') || etagPrevio || null };
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
      const buf = Buffer.from(await res.arrayBuffer());
      const ct = (res.headers.get('content-type') || '').toLowerCase();
      const raw = ct.includes('brotli') ? brotliDecompressSync(buf) : gunzipSync(buf);
      const datos = JSON.parse(raw.toString('utf8'));
      const codec = ct.includes('brotli') ? 'br' : 'gzip';
      console.log(`Descargado a través del relevo (${res.headers.get('x-origen')}, ${(buf.length / 1024).toFixed(0)} KB ${codec})`);
      return { datos, etag: res.headers.get('etag') || null };
    } catch (e) {
      errores.push(`relevo (${intento}): ${e.cause?.code || e.message}`);
      if (intento < 2) await new Promise(r => setTimeout(r, 5000));
    }
  }
  return { fallo: true };
}

async function descargar(etagPrevio) {
  const errores = [];
  const relevo = await porRelevo(errores, etagPrevio);
  if (relevo) {
    if (relevo.fallo) {
      const err = new Error('No se pudo descargar desde el relevo:\n' + errores.join('\n'));
      err.descarga = true;
      throw err;
    }
    return relevo;
  }
  for (const url of FUENTES) {
    for (let intento = 1; intento <= 2; intento++) {
      try {
        const res = await fetch(url, { headers: { Accept: 'application/json', 'User-Agent': UA }, signal: AbortSignal.timeout(240_000) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return { datos: JSON.parse(await res.text()), etag: null };
      } catch (e) {
        errores.push(`fetch ${url} (${intento}): ${e.cause?.code || e.message}`);
      }
      // curl usa el almacén de certificados del sistema: sirve de respaldo si falla la verificación TLS de Node
      try {
        const txt = execFileSync('curl', ['-sS', '--fail', '--connect-timeout', '20', '-m', '240', '-H', 'Accept: application/json', '-A', UA, url], { maxBuffer: 256 * 1024 * 1024 }).toString();
        return { datos: JSON.parse(txt), etag: null };
      } catch (e) {
        errores.push(`curl ${url} (${intento}): ${String(e.message).split('\n')[0]}`);
      }
      if (intento < 2) await new Promise(r => setTimeout(r, 5000 * intento));
    }
  }
  const err = new Error('No se pudo descargar:\n' + errores.join('\n'));
  err.descarga = true;
  throw err;
}

function mediana(a) {
  const s = [...a].sort((x, y) => x - y), n = s.length;
  return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2;
}

function precioValido(prod, v) {
  if (v == null || v <= 0) return false;
  if (prod === 'h2' || prod === 'gnc' || prod === 'gnl') return v < 30;
  return v >= 0.4 && v <= 4;
}

function estadisticas(lista) {
  if (!lista.length) return null;
  let min = lista[0];
  for (const x of lista) if (x.v < min.v) min = x;
  const vs = lista.map(x => x.v);
  return { n: lista.length, med: r3(mediana(vs)), min: r3(min.v), max: r3(Math.max(...vs)), minId: min.id };
}

async function main() {
  const local = process.argv[2];
  const resumenPrevio = await leerResumenPrevio();
  const tPrev = resumenPrevio?.generado ? Date.parse(resumenPrevio.generado) : NaN;
  const minDesdePrevio = Number.isFinite(tPrev) ? (Date.now() - tPrev) / 60_000 : Infinity;

  const resp = local
    ? { datos: JSON.parse(await readFile(local, 'utf8')), etag: null }
    : await descargar(resumenPrevio?.hash);

  if (resp.sinCambios) {
    if (resumenPrevio && minDesdePrevio >= HEARTBEAT_MIN) {
      resumenPrevio.generado = new Date().toISOString();
      if (resp.etag) resumenPrevio.hash = resp.etag;
      await writeFile('data/resumen.json', JSON.stringify(resumenPrevio));
      console.log('Sin cambios de precios; actualizado resumen.json por latido.');
    }
    return;
  }

  const bruto = resp.datos, etag = resp.etag;
  const lista = bruto.ListaEESSPrecio;
  if (!Array.isArray(lista) || lista.length < 1000) throw new Error(`Respuesta inesperada: ${lista?.length ?? 'sin lista'} estaciones`);

  // Relación entre los campos de precio de la respuesta y nuestros productos (recorriendo estaciones por si faltan campos vacíos)
  const campoPorNombre = new Map(Object.entries(PRODUCTOS).map(([p, nom]) => [nom, p]));
  const campos = {};
  const vistas = new Set();
  for (const est of lista) {
    for (const k of Object.keys(est)) {
      if (vistas.has(k)) continue;
      vistas.add(k);
      if (!/^precio /i.test(k)) continue;
      const prod = campoPorNombre.get(norm(k.replace(/^precio /i, '')));
      if (prod) campos[prod] = k;
    }
    if (Object.keys(campos).length === campoPorNombre.size) break;
  }
  const sinCampo = PRINCIPALES.filter(p => !campos[p]);
  if (sinCampo.length) console.warn('Aviso: no aparecen los campos de', sinCampo.join(', '));

  const porProv = {};
  for (const e of lista) {
    const prov = String(e.IDProvincia || '').padStart(2, '0');
    let la = num(e.Latitud), lo = num(e['Longitud (WGS84)']);
    if (!prov || prov === '00') continue;
    // Algunas gasolineras llegan con coordenadas 0,0 o con latitud y longitud cambiadas
    const enEspana = (a, b) => a != null && b != null && a >= 27.4 && a <= 44 && b >= -18.5 && b <= 4.6;
    if (!enEspana(la, lo) && enEspana(lo, la)) [la, lo] = [lo, la];
    if (!enEspana(la, lo)) la = lo = null;
    const p = {};
    for (const prod of Object.keys(PRODUCTOS)) {
      const campo = campos[prod];
      if (!campo) continue;
      const v = num(e[campo]);
      if (precioValido(prod, v)) p[prod] = r3(v);
    }
    if (!Object.keys(p).length) continue;
    const est = {
      id: String(e.IDEESS),
      r: (e['Rótulo'] || '').trim(),
      d: (e['Dirección'] || '').trim(),
      l: (e.Localidad || e.Municipio || '').trim(),
      cp: e['C.P.'] || '',
      h: (e.Horario || '').trim(),
      la: la == null ? null : Math.round(la * 1e5) / 1e5,
      lo: lo == null ? null : Math.round(lo * 1e5) / 1e5,
      p,
    };
    if (e['Tipo Venta'] === 'R') est.res = 1; // venta restringida a socios
    (porProv[prov] ||= []).push(est);
  }

  if (Object.keys(porProv).length < 50) {
    throw new Error(`Respuesta incompleta: solo ${Object.keys(porProv).length} provincias`);
  }

  const fecha = bruto.Fecha || '';
  const resumen = {
    fecha,
    generado: new Date().toISOString(),
    ...(etag ? { hash: etag } : {}),
    nacional: {},
    provincias: {},
  };
  const todasRef = Object.fromEntries(PRINCIPALES.map(p => [p, []]));

  // Precios de la actualización anterior, para saber qué ha cambiado
  const fechaAnterior = resumenPrevio?.fecha ?? null;
  const cambios = {};

  await mkdir('data/prov', { recursive: true });
  let provsCambiadas = 0;
  for (const [prov, ests] of Object.entries(porProv)) {
    let previos = {};
    try { previos = Object.fromEntries(JSON.parse(await readFile(`data/prov/${prov}.json`, 'utf8')).e.map(e => [e.id, e.p])); } catch {}
    for (const e of ests) {
      const ant = previos[e.id];
      if (!ant) continue;
      const c = {};
      for (const prod of new Set([...Object.keys(ant), ...Object.keys(e.p)])) {
        if (ant[prod] !== e.p[prod]) c[prod] = [ant[prod] ?? null, e.p[prod] ?? null];
      }
      if (Object.keys(c).length) cambios[e.id] = { prov, c };
    }
    ests.sort((a, b) => a.l.localeCompare(b.l, 'es') || a.id.localeCompare(b.id));
    const info = { n: ests.length };
    for (const prod of PRINCIPALES) {
      const vals = ests.filter(e => !e.res && e.p[prod] != null).map(e => ({ v: e.p[prod], id: e.id }));
      const s = estadisticas(vals);
      if (s) info[prod] = s;
      if (!FUERA_REFERENCIA.has(prov)) todasRef[prod].push(...vals);
    }
    resumen.provincias[prov] = info;
    if (await escribirSiCambia(`data/prov/${prov}.json`, JSON.stringify({ prov, e: ests }))) provsCambiadas++;
  }
  for (const prod of PRINCIPALES) {
    const s = estadisticas(todasRef[prod]);
    if (s) resumen.nacional[prod] = s;
  }

  // Gasolineras cuyo precio ha cambiado respecto a la actualización anterior: { id: { prov, c: { prod: [antes, ahora] } } }
  const hayCambiosPrecio = Object.keys(cambios).length > 0;
  let faltaCambios = false;
  try { await readFile('data/cambios.json', 'utf8'); } catch { faltaCambios = true; }
  if (hayCambiosPrecio || faltaCambios) {
    await writeFile('data/cambios.json', JSON.stringify({ fecha, anterior: fechaAnterior, n: Object.keys(cambios).length, cambios }));
  }

  // Histórico diario de medianas (se sobrescribe el día en curso)
  let hist = { dias: {} };
  try { hist = JSON.parse(await readFile('data/historico.json', 'utf8')); } catch {}
  const hoy = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Madrid' }).format(new Date());
  const dia = { nac: {}, p: {} };
  for (const prod of PRINCIPALES) if (resumen.nacional[prod]) dia.nac[prod] = resumen.nacional[prod].med;
  for (const [prov, info] of Object.entries(resumen.provincias)) {
    dia.p[prov] = {};
    for (const prod of PRINCIPALES) if (info[prod]) dia.p[prov][prod] = info[prod].med;
  }
  hist.dias[hoy] = dia;
  const claves = Object.keys(hist.dias).sort().slice(-DIAS_HISTORICO);
  hist.dias = Object.fromEntries(claves.map(k => [k, hist.dias[k]]));
  const histCambio = await escribirSiCambia('data/historico.json', JSON.stringify(hist));

  if (provsCambiadas > 0 || hayCambiosPrecio || histCambio || !resumenPrevio || (etag && resumenPrevio.hash !== etag) || minDesdePrevio >= HEARTBEAT_MIN) {
    await writeFile('data/resumen.json', JSON.stringify(resumen));
  }

  const n = Object.values(porProv).reduce((a, b) => a + b.length, 0);
  console.log(`${fecha}: ${n} estaciones en ${Object.keys(porProv).length} provincias. ${Object.keys(cambios).length} con cambios. Mediana 95: ${resumen.nacional.g95?.med} · diésel: ${resumen.nacional.die?.med}`);
}

async function escribirSiCambia(ruta, txt) {
  try { if ((await readFile(ruta, 'utf8')) === txt) return false; } catch {}
  await writeFile(ruta, txt);
  return true;
}

// Si el Ministerio no responde se conservan los últimos datos y la ejecución termina bien, para no mandar
// un correo cada media hora. Solo falla (y avisa) cuando los datos llevan unas 6 h sin actualizarse,
// y después una vez al día, a las 9:00, mientras siga sin actualizar.
async function fallo(e) {
  console.error(e.message);
  if (!e.descarga) process.exit(1);
  let horas = Infinity;
  try { horas = (Date.now() - Date.parse(JSON.parse(await readFile('data/resumen.json', 'utf8')).generado)) / 3_600_000; } catch {}
  const madrid = new Intl.DateTimeFormat('es-ES', { timeZone: 'Europe/Madrid', hour: 'numeric', minute: 'numeric', hourCycle: 'h23' }).formatToParts(new Date());
  const h = +madrid.find(p => p.type === 'hour').value, min = +madrid.find(p => p.type === 'minute').value;
  const avisar = (horas >= 6 && horas < 6.75) || (horas >= 6 && h === 9 && min < 30);
  const texto = `El servicio del Ministerio no responde. Los datos publicados tienen ${horas === Infinity ? '?' : horas.toFixed(1)} h.`;
  if (avisar) { console.log(`::error::${texto}`); process.exit(1); }
  console.log(`::warning::${texto} Se mantienen los últimos datos.`);
}
main().catch(fallo);
