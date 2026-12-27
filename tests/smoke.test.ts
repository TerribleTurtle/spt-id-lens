import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CompactEntity } from '../src/core/types.js';

describe('Wave 0 contract smoke', () => {
  it('has valid sptids.v1.schema.json and frozen manifest contracts', () => {
    const root = process.cwd();
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
      name: string;
      publisher: string;
      activationEvents: string[];
      contributes: {
        commands: Array<{ command: string }>;
        configuration: { properties: Record<string, { scope?: string }> };
      };
    };

    expect(pkg.name).toBe('spt-id-lens');
    expect(pkg.publisher).toBe('terribleturtle');
    expect(pkg.activationEvents).not.toContain('*');
    expect(pkg.activationEvents).not.toContain('onStartupFinished');
    expect(pkg.activationEvents).not.toContain('workspaceContains:**/*.json');
    expect(
      pkg.activationEvents.some((ev) => /workspaceContains:.*BepInEx(?:\/\*\*|\/?$)/i.test(ev))
    ).toBe(false);
    expect(pkg.activationEvents).toContain('workspaceContains:**/user/mods/**');
    expect(pkg.activationEvents).toContain('workspaceContains:**/BepInEx/plugins/spt*/**');

    const commandIds = pkg.contributes.commands.map((c) => c.command);
    expect(commandIds).toEqual([
      'sptIdLens.selectDataSource',
      'sptIdLens.selectLocale',
      'sptIdLens.reloadDatabase',
      'sptIdLens.toggleInlineLabels',
      'sptIdLens.quickSearch',
      'sptIdLens.generateMongoId',
      'sptIdLens.copySelectionWithNames',
      'sptIdLens.scanWorkspace',
    ]);

    expect(Object.keys(pkg.contributes.configuration.properties)).toEqual([
      'sptIdLens.dataSource',
      'sptIdLens.locale',
      'sptIdLens.autoDetect',
      'sptIdLens.inlineLabels.enabled',
      'sptIdLens.diagnostics.enabled',
    ]);

    for (const key of [
      'sptIdLens.dataSource',
      'sptIdLens.locale',
      'sptIdLens.inlineLabels.enabled',
      'sptIdLens.diagnostics.enabled',
    ]) {
      expect(pkg.contributes.configuration.properties[key]?.scope).toBe('resource');
    }

    const schemaPath = join(root, 'schemas', 'sptids.v1.schema.json');
    expect(existsSync(schemaPath)).toBe(true);
    const schema = JSON.parse(readFileSync(schemaPath, 'utf8')) as {
      patternProperties?: Record<string, unknown>;
    };
    expect(schema.patternProperties?.['^[0-9a-fA-F]{24}$']).toBeDefined();

    const entity: CompactEntity = {
      id: '5449016a4bdc2d6f028b456f',
      kind: 'item',
      name: 'Roubles',
      shortName: 'RUB',
    };
    expect(entity.id).toHaveLength(24);
  });
});
