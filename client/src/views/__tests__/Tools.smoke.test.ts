import { describe, expect, it, vi } from 'vitest';
import { nextTick } from 'vue';
import Tools from '../Tools.vue';
import { mountSmokeTest } from '../../test/mountView';
import { useUIStore } from '../../stores/ui';
import { flushPromises } from '@vue/test-utils';

describe('Tools.vue', () => {
  it('mounts without throwing', async () => {
    const wrapper = await mountSmokeTest(Tools, '/tools');
    expect(wrapper.exists()).toBe(true);
  });

  it('renders Spanish copy when locale is switched to "es"', async () => {
    const wrapper = await mountSmokeTest(Tools, '/tools');
    useUIStore().setLocale('es');
    await nextTick();

    expect(wrapper.text()).toContain('Herramientas del Sistema');
    expect(wrapper.text()).toContain('Edita crontab, scripts y archivos de configuración de servicios.');
    expect(wrapper.text()).toContain('Editor de Crontab');
    expect(wrapper.text()).toContain('Guardar');
    expect(wrapper.text()).toContain('Copias de Seguridad');
    expect(wrapper.text()).toContain('Recargar');
  });

  it('does not let a file that failed to load be overwritten', async () => {
    const reply = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.endsWith('/tools/scripts')) return reply(200, [{ id: '1', label: 'Good', path: '/a.sh' }, { id: '2', label: 'Gone', path: '/b.sh' }]);
      if (url.includes('path=%2Fa.sh')) return reply(200, { content: 'echo a' });
      return reply(500, { error: 'unreadable' });
    }));
    const wrapper = await mountSmokeTest(Tools, '/tools');
    const button = (text: string) => wrapper.findAll('button').find((b) => b.text().includes(text))!;
    expect(button('Save').attributes('disabled')).toBeDefined();

    await button('Scripts').trigger('click');
    await flushPromises();
    await wrapper.findAll('p').find((p) => p.text() === '/a.sh')!.trigger('click');
    await flushPromises();
    expect(wrapper.find('textarea').element.value).toBe('echo a');
    expect(button('Save').attributes('disabled')).toBeUndefined();

    await wrapper.findAll('p').find((p) => p.text() === '/b.sh')!.trigger('click');
    await flushPromises();
    expect(wrapper.find('textarea').element.value).toBe('');
    expect(button('Save').attributes('disabled')).toBeDefined();
  });
});
