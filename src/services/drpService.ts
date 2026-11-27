import { toDrpRow } from '@/lib/drpColumns';
import { llamarEnvios } from '@/services/enviosService';
import type { SolicitudDRP } from '@/core/types';

/**
 * Agrega una solicitud como renglón de la pestaña «DRP». Va por el gateway (acción `drp_agregar`, módulo «solicitudes») a Operaciones, que la acomoda por
 * nombre de encabezado. El libro, la pestaña y el token viven en el servidor: el navegador ya no conoce ninguno (antes VITE_DRP_*).
 */
export async function enviarSolicitudDRP(sol: SolicitudDRP): Promise<void> {
  await llamarEnvios('drp_agregar', { row: toDrpRow(sol) });
}
