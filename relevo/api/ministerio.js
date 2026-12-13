// Relevo hacia el servicio REST de carburantes del Ministerio.
// El Ministerio solo acepta conexiones desde la UE y GitHub Actions se ejecuta en EE. UU.: esta función
// corre en Fráncfort (vercel.json), descarga lo que pide la actualización de Surtidor y lo devuelve comprimido
// con gzip (el listado completo ocupa ~12 MB y Vercel no deja responder más de 4,5 MB).
// Solo atiende peticiones con la clave de la variable RELEVO_TOKEN y solo a rutas del servicio de carburantes.
import { gzipSync } from 'node:zlib';
import { timingSafeEqual } from 'node:crypto';

const BASES = [
  'https://sedeaplicaciones.minetur.gob.es/ServiciosRESTCarburantes/PreciosCarburantes/',
  'https://energia.serviciosmin.gob.es/ServiciosRESTCarburantes/PreciosCarburantes/',
];
const RUTA_VALIDA = /^(EstacionesTerrestres|EstacionesTerrestresHist|Listados)\/[A-Za-z0-9/._-]*$/;
const UA = 'Mozilla/5.0 (Surtidor; github.com/mobilityastur/surtidor)';

function autorizado(req) {
  const clave = process.env.RELEVO_TOKEN || '';
  const dada = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (clave.length < 20 || dada.length !== clave.length) return false;
  return timingSafeEqual(Buffer.from(dada), Buffer.from(clave));
}

export default async function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).send('Solo GET');
  if (!autorizado(req)) return res.status(401).send('No autorizado');
  const ruta = String(req.query.ruta || 'EstacionesTerrestres/');
  if (!RUTA_VALIDA.test(ruta) || ruta.includes('..')) return res.status(400).send('Ruta no permitida');

  const errores = [];
  for (const base of BASES) {
    try {
      const r = await fetch(base + ruta, {
        headers: { Accept: 'application/json', 'User-Agent': UA },
        signal: AbortSignal.timeout(25_000),
      });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const cuerpo = Buffer.from(await r.arrayBuffer());
      res.setHeader('Content-Type', 'application/gzip');
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Origen', new URL(base).hostname);
      return res.status(200).send(gzipSync(cuerpo));
    } catch (e) {
      errores.push(`${new URL(base).hostname}: ${e.cause?.code || e.message}`);
    }
  }
  res.status(502).send('El Ministerio no responde desde el relevo: ' + errores.join(' · '));
}
