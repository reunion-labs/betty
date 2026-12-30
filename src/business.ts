import { z } from 'zod';
import { checkoutProviders, findCheckoutProvider } from './checkout-providers.js';
import { configError, validationError } from './errors.js';
import { ensureDir, parseSchema, readYaml, writeFileContent, type YamlFile } from './fsutil.js';
import { rootPaths } from './paths.js';
import { readRegistry, requireRepo, withRootFileLock } from './registry.js';
import { dynamicSchema } from './schema-check.js';
import type {
  BusinessRegistry,
  BusinessRegistryEntry,
  RepoCheckoutPlan,
  RepoCheckoutSelection
} from './types.js';
import { cliName } from './distribution.js';

const namePattern = /^(?!\.{1,2}$)[A-Za-z0-9._-]+$/;

const fullCheckoutSchema = z
  .object({
    type: z.literal('full')
  })
  .strict();

const knownCheckoutSchemas = () => [fullCheckoutSchema, ...checkoutProviders().map((provider) => provider.registrySchema)] as unknown as z.ZodTypeAny[];

// Built on each parse: the arms depend on the checkout providers loaded now. A type
// no loaded plugin provides is kept as is (generic arm); only start and add-repo need its provider.
function checkoutSchema(): z.ZodTypeAny {
  const types = new Set(['full', ...checkoutProviders().map((provider) => provider.type)]);
  const arms = [
    ...knownCheckoutSchemas(),
    z.object({ type: z.string().min(1).refine((type) => !types.has(type)) }).passthrough()
  ] as unknown as [z.ZodTypeAny, z.ZodTypeAny];
  return z.union(arms);
}

// As for repos.yaml: 1 when it is left out, and never written, because versions up to 0.4.0 refuse a file that has it.
const BUSINESS_SCHEMA_VERSION = 1;
const businessRegistryOf = (checkout: z.ZodTypeAny) => z
  .object({
    schema_version: z.literal(BUSINESS_SCHEMA_VERSION).optional(),
    businesses: z.record(
      z.string(),
      z.object({
        repos: z.record(
          z.string(),
          z
            .object({
              checkout
            })
            .strict()
        )
      }).strict()
    )
  })
  .strict()
  .transform(({ businesses }) => ({ businesses }));
const businessRegistrySchema = businessRegistryOf(dynamicSchema(checkoutSchema));

function assertSafeName(kind: 'business' | 'repo', value: string): void {
  if (!namePattern.test(value)) {
    throw validationError(`Invalid ${kind} name.`, 'Use letters, numbers, ".", "_", and "-"; "." and ".." are not allowed.', {
      [kind]: value
    });
  }
}

function validateNameKeys(registry: BusinessRegistry, filePath: string, hint: string | undefined): void {
  for (const [business, entry] of Object.entries(registry.businesses)) {
    if (!namePattern.test(business)) {
      throw configError('Business registry contains an invalid business name.', hint, {
        filePath,
        business
      });
    }
    for (const repo of Object.keys(entry.repos)) {
      if (!namePattern.test(repo)) {
        throw configError('Business registry contains an invalid repo name.', hint, {
          filePath,
          business,
          repo
        });
      }
    }
  }
}

function normalizeCheckout(checkout: RepoCheckoutPlan): RepoCheckoutPlan {
  if (checkout.type === 'full') {
    return { type: 'full' };
  }
  const provider = findCheckoutProvider(checkout.type);
  return provider ? provider.normalize(checkout) : checkout;
}

const BUSINESS_LABEL = 'Business registry';

// What a reader of businesses.yaml says about a file it cannot use: the same hint for a syntax error and a schema error.
function businessFile(root: string): YamlFile {
  return {
    label: BUSINESS_LABEL,
    schemaVersion: BUSINESS_SCHEMA_VERSION,
    forms: () => knownCheckoutSchemas().map(businessRegistryOf),
    hint: `Fix <agent-root>/${rootPaths(root).storage.configDirName}/businesses.yaml (details.line and details.column, details.issues or the named business and repo say where), or move it away and register the business repos again with \`${cliName()} business add <business> --repo <repo> --checkout full --json\`.`
  };
}

function validateRegistry(value: unknown, filePath: string, file: YamlFile): BusinessRegistry {
  const data = parseSchema(businessRegistrySchema, value, filePath, file) as BusinessRegistry;
  validateNameKeys(data, filePath, file.hint);
  return data;
}

export async function readBusinessRegistry(root: string): Promise<BusinessRegistry> {
  const filePath = rootPaths(root).businesses;
  const file = businessFile(root);
  return validateRegistry(await readYaml<unknown>(filePath, { businesses: {} }, file), filePath, file);
}

export async function writeBusinessRegistry(root: string, registry: BusinessRegistry): Promise<void> {
  await ensureDir(rootPaths(root).configDir);
  const filePath = rootPaths(root).businesses;
  await writeFileContent(filePath, businessRegistrySchema, validateRegistry(registry, filePath, { label: BUSINESS_LABEL }), businessFile(root));
}

export async function addBusinessRepo(
  root: string,
  business: string,
  repo: string,
  checkout: RepoCheckoutPlan
): Promise<{ business: string; repo: string; checkout: RepoCheckoutPlan }> {
  assertSafeName('business', business);
  assertSafeName('repo', repo);
  const registry = await readRegistry(root);
  requireRepo(registry, repo);
  // The read-modify-write holds businesses.lock, so concurrent `business add` calls all land.
  return withRootFileLock(root, 'businesses.lock', 'business registry', 'the business registry', async () => {
    const businessRegistry = await readBusinessRegistry(root);
    const entry: BusinessRegistryEntry = businessRegistry.businesses[business] || { repos: {} };
    entry.repos[repo] = { checkout: normalizeCheckout(checkout) };
    businessRegistry.businesses[business] = entry;
    await writeBusinessRegistry(root, businessRegistry);
    return { business, repo, checkout: entry.repos[repo].checkout };
  });
}

export async function listBusinesses(root: string): Promise<Array<{ business: string; repos: string[] }>> {
  const registry = await readBusinessRegistry(root);
  return Object.entries(registry.businesses)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([business, entry]) => ({
      business,
      repos: Object.keys(entry.repos).sort()
    }));
}

export async function showBusiness(root: string, business: string): Promise<{ business: string; repos: BusinessRegistryEntry['repos'] }> {
  assertSafeName('business', business);
  const registry = await readBusinessRegistry(root);
  const entry = registry.businesses[business];
  if (!entry) {
    throw configError(`Business "${business}" is not registered`, `Use ${cliName()} business add to register it.`, {
      business
    });
  }
  return { business, repos: entry.repos };
}

function businessRepoKey(business: string, repo: string): string {
  return `${business}/${repo}`;
}

function parseBusinessRepoPair(value: string): { business: string; repo: string; key: string } {
  const parts = value.split('/');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw validationError('Invalid --business-repo value.', 'Use the exact <business>/<repo> format.', {
      businessRepo: value
    });
  }
  const [business, repo] = parts;
  assertSafeName('business', business);
  assertSafeName('repo', repo);
  return { business, repo, key: businessRepoKey(business, repo) };
}

function addSelection(
  selections: Map<string, RepoCheckoutSelection>,
  repo: string,
  checkout: RepoCheckoutPlan,
  business: string | null
): void {
  const existing = selections.get(repo);
  if (!existing) {
    selections.set(repo, {
      repo,
      checkout: normalizeCheckout(checkout),
      businesses: business ? [business] : []
    });
    return;
  }
  if (business && !existing.businesses.includes(business)) {
    existing.businesses.push(business);
  }
  if (existing.checkout.type !== checkout.type) {
    throw validationError('Repo checkout type conflict.', `Use either ${checkoutTypes().join(' or ')} checkout for a repo in one start command.`, {
      repo,
      existingCheckout: existing.checkout,
      requestedCheckout: checkout,
      businesses: existing.businesses
    });
  }
  findCheckoutProvider(checkout.type)?.merge(existing.checkout, checkout);
}

export async function expandBusinessSelection(
  root: string,
  businessRepoPairs: string[],
  businessAllNames: string[],
  directRepoNames: string[]
): Promise<{ businesses: string[]; businessRepoSelections: string[]; selections: RepoCheckoutSelection[] }> {
  const uniqueBusinessAllNames: string[] = [];
  for (const business of businessAllNames) {
    assertSafeName('business', business);
    if (!uniqueBusinessAllNames.includes(business)) {
      uniqueBusinessAllNames.push(business);
    }
  }
  const parsedPairs: Array<{ business: string; repo: string; key: string }> = [];
  const seenPairs = new Set<string>();
  for (const value of businessRepoPairs) {
    const pair = parseBusinessRepoPair(value);
    if (!seenPairs.has(pair.key)) {
      seenPairs.add(pair.key);
      parsedPairs.push(pair);
    }
  }
  const uniqueDirectRepos: string[] = [];
  for (const repo of directRepoNames) {
    assertSafeName('repo', repo);
    if (!uniqueDirectRepos.includes(repo)) {
      uniqueDirectRepos.push(repo);
    }
  }

  const repoRegistry = await readRegistry(root);
  const selections = new Map<string, RepoCheckoutSelection>();
  const businesses: string[] = [];
  const businessRepoSelections: string[] = [];
  const selectedPairKeys = new Set<string>();

  const addBusinessRepoSelection = (
    businessRegistry: BusinessRegistry,
    business: string,
    repo: string,
    key: string
  ): void => {
    const entry = businessRegistry.businesses[business];
    if (!entry) {
      throw configError(`Business "${business}" is not registered`, `Use ${cliName()} business add to register it.`, {
        business
      });
    }
    const repoEntry = entry.repos[repo];
    if (!repoEntry) {
      throw configError(`Repo "${repo}" is not registered under business "${business}"`, `Use ${cliName()} business show to inspect registered repos.`, {
        business,
        repo
      });
    }
    requireRepo(repoRegistry, repo);
    if (!selectedPairKeys.has(key)) {
      selectedPairKeys.add(key);
      businessRepoSelections.push(key);
    }
    if (!businesses.includes(business)) {
      businesses.push(business);
    }
    addSelection(selections, repo, repoEntry.checkout, business);
  };

  if (uniqueBusinessAllNames.length > 0 || parsedPairs.length > 0) {
    const businessRegistry = await readBusinessRegistry(root);
    for (const business of uniqueBusinessAllNames) {
      const entry = businessRegistry.businesses[business];
      if (!entry) {
        throw configError(`Business "${business}" is not registered`, `Use ${cliName()} business add to register it.`, {
          business
        });
      }
      for (const [repo, repoEntry] of Object.entries(entry.repos)) {
        requireRepo(repoRegistry, repo);
        // Always a new key: the business names are deduplicated, and this loop runs before any explicit pair.
        const key = businessRepoKey(business, repo);
        selectedPairKeys.add(key);
        businessRepoSelections.push(key);
        if (!businesses.includes(business)) {
          businesses.push(business);
        }
        addSelection(selections, repo, repoEntry.checkout, business);
      }
    }
    for (const pair of parsedPairs) {
      addBusinessRepoSelection(businessRegistry, pair.business, pair.repo, pair.key);
    }
  }

  for (const repo of uniqueDirectRepos) {
    requireRepo(repoRegistry, repo);
    addSelection(selections, repo, { type: 'full' }, null);
  }

  return {
    businesses,
    businessRepoSelections,
    selections: [...selections.values()]
  };
}

/** `full`, then the types of the loaded providers, for help and hints. */
export function checkoutTypes(): string[] {
  return ['full', ...checkoutProviders().map((provider) => provider.type)];
}

export function checkoutFromCli(options: Record<string, unknown> & { checkout?: string }): RepoCheckoutPlan {
  if (options.checkout === 'full') {
    return { type: 'full' };
  }
  const provider = findCheckoutProvider(options.checkout as string);
  if (!provider) {
    throw validationError('Invalid --checkout value.', `Use ${checkoutTypes().map((type) => `--checkout ${type}`).join(' or ')}.`, {
      checkout: options.checkout
    });
  }
  return provider.cli.fromOptions(options);
}
