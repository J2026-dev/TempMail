import { z } from 'zod';

// Only public display options go here. Script paths are fixed in the web build.
export const plugins = new Map([
  ['mail-muse', {
    key: 'plugin_mail_muse',
    defaults: { enabled: false, size: 180, side: 'right' },
    schema: z.object({
      enabled: z.boolean(),
      size: z.number().int().min(96).max(320),
      side: z.enum(['left', 'right'])
    }).strict()
  }]
]);

export const pluginKeys = Array.from(plugins.values(), plugin => plugin.key);

export function pluginOptions(plugin, value) {
  const result = plugin.schema.safeParse(value);
  return result.success ? result.data : { ...plugin.defaults };
}

export function publicPlugins(settings) {
  return Object.fromEntries(Array.from(plugins, ([id, plugin]) => {
    return [id, pluginOptions(plugin, settings[plugin.key])];
  }));
}
