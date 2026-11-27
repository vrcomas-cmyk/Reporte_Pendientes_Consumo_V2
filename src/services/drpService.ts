import { formatFechaCaducidad } from '@/lib/utils';
import { llamarEnvios } from '@/services/enviosService';
import type { SolicitudDRP } from '@/core/types';

export interface ResultadoDrp { folio?: string; filas?: [number, number]; lineas?: number }

/**
 * Envía una solicitud DRP por el gateway (acción `drp_enviar`, módulo «solicitudes») a Operaciones, que usa SU flujo de siempre: la registra en la hoja de
 * requerimientos (REQ VLAD), le da folio, manda el correo a los contactos del Directorio DRP y la anota en «Solicitudes DRP». El navegador no conoce libro,
 * pestaña ni token. `clave` (id local + fecha) hace que un reenvío de la MISMA solicitud no repita folio ni correo.
 */
export async function enviarSolicitudDRP(sol: SolicitudDRP): Promise<ResultadoDrp> {
  return llamarEnvios<ResultadoDrp>('drp_enviar', {
    clave: `portal-${sol.id ?? 'x'}-${sol.fechaSolicitud}`.replace(/[^A-Za-z0-9_.:|-]/g, '').slice(0, 80),
    solicitudes: [{
      centroOrigen: sol.centroOrigen, almacenOrigen: sol.almacenOrigen, centroDestino: sol.centroDestino, almacenDestino: sol.almacenDestino,
      codigo: sol.codigo, descripcion: sol.descripcion, cantidad: sol.cantidad, um: sol.um, lote: sol.lote,
      caducidad: formatFechaCaducidad(sol.fechaCaducidad), comentarios: sol.comentarios, pedidos: sol.pedidos,
    }],
  });
}
