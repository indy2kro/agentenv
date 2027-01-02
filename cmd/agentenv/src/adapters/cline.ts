/**
 * Cline CLI Adapter — delegates to `rtk init --agent cline`.
 */

import * as path from 'path';
import { RtkDelegationAdapter } from './rtk-delegation.js';
import type { AdapterConfig } from './base.js';
import { RTK_INIT_FLAGS } from '../toolchain/rtk.js';
import { homeDir } from './agent-dirs.js';

export class ClineAdapter extends RtkDelegationAdapter {
  constructor(config: AdapterConfig) {
    super(config, {
      agentKey: 'cline',
      label: 'Cline CLI',
      rtkFlags: RTK_INIT_FLAGS.cline,
      configDir: path.join(homeDir(), '.cline'),
      // rtk 0.49.0 writes .clinerules into the project dir, not RTK.md.
      expectedFile: '.clinerules',
      projectOnly: true,
    });
  }
}
