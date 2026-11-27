import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/supabaseClient', () => ({ API_URL: 'https://gw.test/exec', tokenSesion: () => 'tok' }));

import { firmarUrlProxy, urlProxy } from './datosProxy';

describe('firmarUrlProxy', () => {
  it('manda la ruta como parámetro (Apps Script no responde CORS con una ruta tras /exec) y agrega la sesión', () => {
    const u = new URL(firmarUrlProxy(`${urlProxy('pedidos_sheets_url')}?action=hoja&hoja=A B`));
    expect(u.origin + u.pathname).toBe('https://gw.test/exec');
    expect(u.searchParams.get('ruta')).toBe('datos/pedidos_sheets_url');
    expect(u.searchParams.get('action')).toBe('hoja');
    expect(u.searchParams.get('hoja')).toBe('A B');
    expect(u.searchParams.get('token')).toBe('tok');
  });
  it('funciona sin parámetros', () => {
    expect(new URL(firmarUrlProxy(urlProxy('appscript_catalog_url'))).searchParams.get('ruta')).toBe('datos/appscript_catalog_url');
  });
});
