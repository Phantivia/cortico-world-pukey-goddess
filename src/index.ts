/** Package entry: the default export is the `WorldDefinition`. */
import { PUKEY } from './definition.ts';

export default PUKEY;

export { PUKEY };
export { PUKEY_DEFAULTS, PUKEY_ID, pukeyConfigGroup } from './config.ts';
export type { PukeyConfigSection } from './config.ts';
export { PukeyWorld, type PukeyWorldOptions } from './world.ts';
export { PUKEY_TOOL_DECLS } from './tools.ts';
