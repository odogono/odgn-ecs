#!/usr/bin/env bun
/* eslint-disable no-console */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import { DIST_DIR, EXT_ROOT, buildExtension } from './build';
import { createZip, type ZipEntryInput } from './zip';

const REPO_ROOT = resolve(EXT_ROOT, '../../..');

type ExtensionManifest = {
  activationEvents: string[];
  categories: string[];
  contributes: Record<string, unknown>;
  description: string;
  displayName: string;
  engines: { vscode: string };
  homepage: string;
  license: string;
  main: string;
  name: string;
  publisher: string;
  repository: { type: string; url: string };
  version: string;
};

const xmlEscape = (value: string): string =>
  value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');

const CONTENT_TYPES_XML = `<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension=".json" ContentType="application/json"/>
  <Default Extension=".js" ContentType="application/javascript"/>
  <Default Extension=".md" ContentType="text/markdown"/>
  <Default Extension=".vsixmanifest" ContentType="text/xml"/>
  <Default Extension=".txt" ContentType="text/plain"/>
</Types>
`;

const buildVsixManifest = (
  pkg: ExtensionManifest
): string => `<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011" xmlns:d="http://schemas.microsoft.com/developer/vsx-schema-design/2011">
  <Metadata>
    <Identity Language="en-US" Id="${xmlEscape(pkg.name)}" Version="${xmlEscape(pkg.version)}" Publisher="${xmlEscape(pkg.publisher)}" />
    <DisplayName>${xmlEscape(pkg.displayName)}</DisplayName>
    <Description xml:space="preserve">${xmlEscape(pkg.description)}</Description>
    <Categories>${xmlEscape(pkg.categories.join(','))}</Categories>
    <Properties>
      <Property Id="Microsoft.VisualStudio.Code.Engine" Value="${xmlEscape(pkg.engines.vscode)}" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionDependencies" Value="" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionPack" Value="" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionKind" Value="workspace" />
      <Property Id="Microsoft.VisualStudio.Services.Links.Source" Value="${xmlEscape(pkg.homepage)}" />
      <Property Id="Microsoft.VisualStudio.Services.Links.Getstarted" Value="${xmlEscape(pkg.homepage)}" />
      <Property Id="Microsoft.VisualStudio.Services.Links.GitHub" Value="${xmlEscape(pkg.homepage)}" />
    </Properties>
  </Metadata>
  <Installation>
    <InstallationTarget Id="Microsoft.VisualStudio.Code" />
  </Installation>
  <Dependencies />
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Content.Details" Path="extension/README.md" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Content.License" Path="extension/LICENSE.txt" Addressable="true" />
  </Assets>
</PackageManifest>
`;

/** Produces the packed filename (`edl-vscode-<version>.vsix`). */
export const vsixFileName = (version: string): string =>
  `edl-vscode-${version}.vsix`;

/** Builds the bundles and writes a self-contained `.vsix` package. */
export const packageVsix = async (outputPath?: string): Promise<string> => {
  const rawPkg = JSON.parse(
    readFileSync(join(EXT_ROOT, 'package.json'), 'utf8')
  ) as ExtensionManifest;

  await buildExtension(DIST_DIR);

  const shippedManifest: ExtensionManifest = {
    activationEvents: rawPkg.activationEvents,
    categories: rawPkg.categories,
    contributes: rawPkg.contributes,
    description: rawPkg.description,
    displayName: rawPkg.displayName,
    engines: rawPkg.engines,
    homepage: rawPkg.homepage,
    license: rawPkg.license,
    main: rawPkg.main,
    name: rawPkg.name,
    publisher: rawPkg.publisher,
    repository: rawPkg.repository,
    version: rawPkg.version
  };

  const entries: ZipEntryInput[] = [
    { data: CONTENT_TYPES_XML, name: '[Content_Types].xml' },
    {
      data: buildVsixManifest(shippedManifest),
      name: 'extension.vsixmanifest'
    },
    {
      data: `${JSON.stringify(shippedManifest, null, 2)}\n`,
      name: 'extension/package.json'
    },
    {
      data: readFileSync(join(EXT_ROOT, 'README.md')),
      name: 'extension/README.md'
    },
    {
      data: readFileSync(join(REPO_ROOT, 'LICENSE')),
      name: 'extension/LICENSE.txt'
    },
    {
      data: readFileSync(join(EXT_ROOT, 'language-configuration.json')),
      name: 'extension/language-configuration.json'
    },
    {
      data: readFileSync(join(EXT_ROOT, 'syntaxes/edl.tmLanguage.json')),
      name: 'extension/syntaxes/edl.tmLanguage.json'
    },
    {
      data: readFileSync(join(DIST_DIR, 'extension.js')),
      name: 'extension/dist/extension.js'
    },
    {
      data: readFileSync(join(DIST_DIR, 'server.js')),
      name: 'extension/dist/server.js'
    }
  ];

  const target = resolve(
    outputPath ?? join(REPO_ROOT, 'dist/vscode', vsixFileName(rawPkg.version))
  );
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, createZip(entries));
  return target;
};

if (import.meta.main) {
  const out = await packageVsix(process.argv[2]);
  console.log(`packed ${out}`);
}
