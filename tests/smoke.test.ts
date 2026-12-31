import { describe, expect, it } from 'vitest';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  buildRawEntityUriString,
  RAW_ENTITY_AUTHORITY,
  RAW_ENTITY_SCHEME,
} from '../src/core/rawEntityExtractor.js';
import { stripCommentsPreservingPositions } from '../src/core/scanner.js';
import type { CompactEntity } from '../src/core/types.js';

describe('v1.0.0 locked public contract smoke', () => {
  it('locks final manifest contracts, sptids.v1.schema.json, changelog header, and Forge listing hygiene', () => {
    const root = process.cwd();
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
      name: string;
      version: string;
      publisher: string;
      galleryBanner?: { color?: string; theme?: string };
      engines?: { vscode?: string };
      bin?: Record<string, string>;
      capabilities?: {
        untrustedWorkspaces?: {
          supported: string | boolean;
          restrictedConfigurations?: string[];
        };
      };
      activationEvents: string[];
      contributes: {
        languages: Array<{ id: string; filenames: string[] }>;
        jsonValidation: Array<{ fileMatch: string[]; url: string }>;
        commands: Array<{
          command: string;
          title: string;
          category?: string;
          icon?: string;
        }>;
        menus?: {
          'editor/context'?: Array<{ submenu?: string; command?: string; when?: string }>;
          commandPalette?: Array<{ command: string; when?: string }>;
          'view/title'?: Array<{ command: string; when?: string }>;
          'view/item/context'?: Array<{ command: string; when?: string }>;
        };
        configuration: {
          properties: Record<
            string,
            {
              type: string;
              default: unknown;
              scope?: string;
              order?: number;
              markdownDescription?: string;
            }
          >;
        };
        viewsContainers: { activitybar: Array<{ id: string }> };
        views: Record<string, Array<{ id: string }>>;
        viewsWelcome: Array<{ view: string; when: string }>;
      };
    };

    expect(pkg.name).toBe('spt-id-lens');
    expect(pkg.publisher).toBe('terribleturtle');
    expect(pkg.version).toMatch(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/);
    expect(pkg.galleryBanner).toEqual({ color: '#161B20', theme: 'dark' });
    expect(pkg.engines?.vscode).toBe('^1.85.0');
    expect(pkg.bin).toEqual({ 'spt-id-lens-mcp': './dist/mcp-server.js' });

    // Negative activation hygiene guards
    expect(pkg.activationEvents).not.toContain('*');
    expect(pkg.activationEvents).not.toContain('onStartupFinished');
    expect(pkg.activationEvents).not.toContain('workspaceContains:**/*.json');
    expect(
      pkg.activationEvents.some((ev) => /workspaceContains:.*BepInEx(?:\/\*\*|\/?$)/i.test(ev))
    ).toBe(false);

    // Locked Workspace Trust capability (limited mode with restricted external/path configs)
    expect(pkg.capabilities?.untrustedWorkspaces).toMatchObject({
      supported: 'limited',
      restrictedConfigurations: [
        'sptIdLens.dataSource',
        'sptIdLens.extraIdFiles',
        'sptIdLens.indexInstalledMods',
      ],
    });

    // Locked v1.0.0 bounded activation events
    expect(pkg.activationEvents).toEqual([
      'workspaceContains:**/mod.watch.jsonc',
      'workspaceContains:**/.sptids*',
      'workspaceContains:**/SPT_Data/**',
      'workspaceContains:**/user/mods/**',
      'workspaceContains:**/BepInEx/plugins/spt*/**',
      'workspaceContains:**/*.csproj',
      'workspaceContains:**/package.json',
      'onView:sptIdLens.status',
      'onView:sptIdLens.browser',
      'onCommand:sptIdLens.selectDataSource',
      'onCommand:sptIdLens.selectLocale',
      'onCommand:sptIdLens.reloadDatabase',
      'onCommand:sptIdLens.toggleInlineLabels',
      'onCommand:sptIdLens.toggleIndexInstalledMods',
      'onCommand:sptIdLens.quickSearch',
      'onCommand:sptIdLens.generateMongoId',
      'onCommand:sptIdLens.copySelectionWithNames',
      'onCommand:sptIdLens.scanWorkspace',
      'onCommand:sptIdLens.openRawJson',
      'onCommand:sptIdLens.exportSptIdsFromMod',
      'onCommand:sptIdLens.browseCategories',
      'onCommand:sptIdLens.peekDescendants',
      'onCommand:sptIdLens.copyMcpConfig',
    ]);

    // Locked v1.0.0 commands
    const commandIds = pkg.contributes.commands.map((c) => c.command);
    expect(commandIds).toEqual([
      'sptIdLens.selectDataSource',
      'sptIdLens.selectLocale',
      'sptIdLens.reloadDatabase',
      'sptIdLens.toggleInlineLabels',
      'sptIdLens.toggleIndexInstalledMods',
      'sptIdLens.quickSearch',
      'sptIdLens.generateMongoId',
      'sptIdLens.copySelectionWithNames',
      'sptIdLens.scanWorkspace',
      'sptIdLens.openRawJson',
      'sptIdLens.exportSptIdsFromMod',
      'sptIdLens.browseCategories',
      'sptIdLens.peekDescendants',
      'sptIdLens.copyMcpConfig',
      'sptIdLens.browserSwitchMode',
      'sptIdLens.browserFilter',
      'sptIdLens.browserClearFilter',
      'sptIdLens.browserInsertId',
      'sptIdLens.browserCopyId',
      'sptIdLens.browserBulkInsert',
    ]);

    // 14 public commands use split category + short title; status view/title commands carry icons
    for (const cmd of pkg.contributes.commands.slice(0, 14)) {
      expect(cmd.category, `${cmd.command} must set category`).toBe('SPT ID Lens');
      expect(cmd.title, `${cmd.command} title must not repeat category prefix`).not.toMatch(
        /^SPT ID Lens:/
      );
    }
    expect(
      pkg.contributes.commands.find((c) => c.command === 'sptIdLens.quickSearch')?.icon
    ).toBe('$(search)');
    expect(
      pkg.contributes.commands.find((c) => c.command === 'sptIdLens.reloadDatabase')?.icon
    ).toBe('$(refresh)');

    // Editor context submenu stays quiet outside SPT workspaces / raw tabs / recognized IDs
    const editorCtxEntry = pkg.contributes.menus?.['editor/context']?.find(
      (m) => m.submenu === 'sptIdLens.editorMenu'
    );
    expect(editorCtxEntry?.when).toContain('sptIdLens.inSptContext');
    expect(editorCtxEntry?.when).toContain('spt-id-lens');

    // View-only browser commands must stay hidden from the Command Palette
    expect(pkg.contributes.menus?.commandPalette).toEqual([
      { command: 'sptIdLens.browserSwitchMode', when: 'false' },
      { command: 'sptIdLens.browserFilter', when: 'false' },
      { command: 'sptIdLens.browserClearFilter', when: 'false' },
      { command: 'sptIdLens.browserInsertId', when: 'false' },
      { command: 'sptIdLens.browserCopyId', when: 'false' },
      { command: 'sptIdLens.browserBulkInsert', when: 'false' },
    ]);
    expect(pkg.contributes.menus?.['view/title']).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          command: 'sptIdLens.quickSearch',
          when: 'view == sptIdLens.status',
        }),
        expect.objectContaining({
          command: 'sptIdLens.reloadDatabase',
          when: 'view == sptIdLens.status',
        }),
      ])
    );
    expect(pkg.contributes.menus?.['view/title']?.length).toBeGreaterThanOrEqual(5);
    expect(pkg.contributes.menus?.['view/item/context']?.length).toBeGreaterThanOrEqual(5);

    // Locked v1.0.0 settings (keys, types, defaults, and resource scopes)
    const props = pkg.contributes.configuration.properties;
    expect(Object.keys(props)).toEqual([
      'sptIdLens.dataSource',
      'sptIdLens.locale',
      'sptIdLens.autoDetect',
      'sptIdLens.inlineLabels.enabled',
      'sptIdLens.diagnostics.enabled',
      'sptIdLens.extraIdFiles',
      'sptIdLens.indexInstalledMods',
    ]);
    expect(props['sptIdLens.dataSource']).toMatchObject({
      type: 'string',
      default: '',
      scope: 'resource',
    });
    expect(props['sptIdLens.locale']).toMatchObject({
      type: 'string',
      default: 'en',
      scope: 'resource',
    });
    expect(props['sptIdLens.autoDetect']).toMatchObject({
      type: 'boolean',
      default: true,
    });
    expect(props['sptIdLens.autoDetect']?.scope).toBeUndefined();
    expect(props['sptIdLens.inlineLabels.enabled']).toMatchObject({
      type: 'boolean',
      default: true,
      scope: 'resource',
    });
    expect(props['sptIdLens.diagnostics.enabled']).toMatchObject({
      type: 'boolean',
      default: true,
      scope: 'resource',
    });
    expect(props['sptIdLens.extraIdFiles']).toMatchObject({
      type: 'array',
      default: [],
      scope: 'resource',
    });
    expect(props['sptIdLens.indexInstalledMods']).toMatchObject({
      type: 'boolean',
      default: false,
      scope: 'resource',
    });
    const settingEntries = Object.entries(props);
    settingEntries.forEach(([key, def], idx) => {
      expect(def.order, `${key} order`).toBe(idx + 1);
      expect(def.markdownDescription, `${key} markdownDescription`).toBeTruthy();
    });

    // Locked language, schema validation, and sidebar contributions
    expect(pkg.contributes.languages).toEqual([
      {
        id: 'jsonc',
        filenames: ['.sptids', '.sptids.json', '.sptids.jsonc'],
      },
    ]);
    expect(pkg.contributes.jsonValidation).toEqual([
      {
        fileMatch: ['.sptids', '.sptids.json', '.sptids.jsonc'],
        url: './schemas/sptids.v1.schema.json',
      },
    ]);
    expect(pkg.contributes.viewsContainers.activitybar.map((v) => v.id)).toEqual(['sptIdLens']);
    expect(pkg.contributes.views['sptIdLens']?.map((v) => v.id)).toEqual([
      'sptIdLens.status',
      'sptIdLens.browser',
    ]);
    expect(pkg.contributes.viewsWelcome).toEqual([
      expect.objectContaining({
        view: 'sptIdLens.status',
        when: '!sptIdLens.hasDataSource',
      }),
      expect.objectContaining({
        view: 'sptIdLens.browser',
        when: '!sptIdLens.hasDataSource',
      }),
    ]);

    // Locked sptids.v1.schema.json contract (strict anyOf: v1 + legacy .sptids parity)
    const schemaPath = join(root, 'schemas', 'sptids.v1.schema.json');
    expect(existsSync(schemaPath)).toBe(true);
    const schema = JSON.parse(readFileSync(schemaPath, 'utf8')) as {
      $schema?: string;
      type?: string;
      definitions?: {
        v1Entry?: {
          oneOf?: Array<{
            type?: string;
            minLength?: number;
            required?: string[];
            additionalProperties?: boolean;
            properties?: Record<string, unknown>;
          }>;
        };
      };
      anyOf?: Array<{
        type?: string;
        additionalProperties?: boolean;
        not?: { required?: string[] };
        properties?: Record<string, { type?: string; const?: unknown }>;
        patternProperties?: Record<string, unknown>;
      }>;
    };
    expect(schema.$schema).toBe('http://json-schema.org/draft-07/schema#');
    expect(schema.type).toBe('object');
    expect(schema.anyOf).toHaveLength(3);
    const v1Branch = schema.anyOf?.[0];
    expect(v1Branch?.additionalProperties).toBe(false);
    expect(v1Branch?.properties?.['$schema']?.type).toBe('string');
    expect(v1Branch?.properties?.['schemaVersion']?.const).toBe(1);
    expect(v1Branch?.patternProperties?.['^[0-9a-fA-F]{24}$']).toEqual({
      $ref: '#/definitions/v1Entry',
    });
    const v1Entry = schema.definitions?.v1Entry;
    expect(v1Entry?.oneOf).toHaveLength(2);
    expect(v1Entry?.oneOf?.[0]).toMatchObject({ type: 'string', minLength: 1 });
    expect(v1Entry?.oneOf?.[1]).toMatchObject({
      type: 'object',
      required: ['name'],
      additionalProperties: false,
    });
    expect(Object.keys(v1Entry?.oneOf?.[1]?.properties ?? {})).toEqual([
      'name',
      'shortName',
      'kind',
      'parentId',
      'description',
    ]);
    // Both legacy branches must disallow schemaVersion and reject arbitrary root keys
    expect(schema.anyOf?.[1]?.not).toEqual({ required: ['schemaVersion'] });
    expect(schema.anyOf?.[1]?.additionalProperties).toBe(false);
    expect(schema.anyOf?.[2]?.not).toEqual({ required: ['schemaVersion'] });
    expect(schema.anyOf?.[2]?.additionalProperties).toBe(false);

    // Locked virtual read-only scheme contract
    expect(RAW_ENTITY_SCHEME).toBe('spt-id-lens');
    expect(RAW_ENTITY_AUTHORITY).toBe('entity');
    expect(buildRawEntityUriString('item', '5449016a4bdc2d6f028b456f')).toBe(
      'spt-id-lens://entity/item/5449016a4bdc2d6f028b456f.jsonc'
    );

    // Release hygiene: CHANGELOG.md version header & Forge listing forbidden-term check
    const changelog = readFileSync(join(root, 'CHANGELOG.md'), 'utf8');
    expect(changelog).toMatch(new RegExp(`^## \\[${pkg.version.replace(/\./g, '\\.')}\\]`, 'm'));

    const forgeListingPath = join(root, 'docs', 'FORGE_LISTING.md');
    expect(existsSync(forgeListingPath)).toBe(true);
    const forgeListing = readFileSync(forgeListingPath, 'utf8');
    expect(forgeListing, 'docs/FORGE_LISTING.md must not contain Forge-censored terms').not.toMatch(
      /tarkov|\beft\b/i
    );

    const entity: CompactEntity = {
      id: '5449016a4bdc2d6f028b456f',
      kind: 'item',
      name: 'Roubles',
      shortName: 'RUB',
    };
    expect(entity.id).toHaveLength(24);
  });

  it('enforces hexagonal zero-vscode src/core & src/mcp boundaries and forbids MarkdownString.isTrusted = true', () => {
    const root = process.cwd();
    for (const pureDirName of ['core', 'mcp']) {
      const pureDir = join(root, 'src', pureDirName);
      for (const file of readdirSync(pureDir).filter((f) => f.endsWith('.ts'))) {
        const content = readFileSync(join(pureDir, file), 'utf8');
        expect(content, `src/${pureDirName}/${file} must never import vscode`).not.toMatch(
          /from\s+['"]vscode['"]/
        );
      }
    }

    const srcDirs = [
      join(root, 'src'),
      join(root, 'src', 'core'),
      join(root, 'src', 'mcp'),
      join(root, 'src', 'vscode'),
      join(root, 'src', 'worker'),
    ];
    for (const dir of srcDirs) {
      for (const file of readdirSync(dir).filter((f) => f.endsWith('.ts'))) {
        const content = stripCommentsPreservingPositions(readFileSync(join(dir, file), 'utf8'), '.ts');
        expect(content, `${file} must never set isTrusted = true`).not.toMatch(
          /\bisTrusted\s*=\s*true\b/
        );
      }
    }
  });
});
