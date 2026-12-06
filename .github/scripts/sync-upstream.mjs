import fs from 'fs'
import path from 'path'
import { execFileSync } from 'child_process'

const UPSTREAM_ROOT = process.argv[2]
if (!UPSTREAM_ROOT || !fs.existsSync(UPSTREAM_ROOT)) {
  console.error('Usage: node sync-upstream.mjs <upstream-repo-dir>')
  process.exit(1)
}

const UPSTREAM_BAILEYS_DIR = path.join(UPSTREAM_ROOT, 'packages', 'baileys')
const UPSTREAM_LIB_DIR = fs.existsSync(path.join(UPSTREAM_BAILEYS_DIR, 'lib'))
  ? path.join(UPSTREAM_BAILEYS_DIR, 'lib')
  : UPSTREAM_ROOT
const TARGET_LIB_DIR = path.resolve('lib')

function walkJsFiles(dir, base = dir) {
  const results = []
  if (!fs.existsSync(dir)) return results
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      results.push(...walkJsFiles(full, base))
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      const rel = path.relative(base, full).split(path.sep).join('/')
      results.push({ full, rel })
    }
  }
  return results
}

function loadWorkspaceVersions(upstreamRoot) {
  const versions = {}
  const packagesDir = path.join(upstreamRoot, 'packages')
  if (!fs.existsSync(packagesDir)) return versions
  for (const entry of fs.readdirSync(packagesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const pkgPath = path.join(packagesDir, entry.name, 'package.json')
    if (!fs.existsSync(pkgPath)) continue
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
    if (pkg.name && pkg.version) {
      versions[pkg.name] = pkg.version
    }
  }
  return versions
}

function syncDependencies(upstreamRoot, upstreamBaileysDir) {
  const upstreamPkgPath = path.join(upstreamBaileysDir, 'package.json')
  const localPkgPath = path.resolve('package.json')
  if (!fs.existsSync(upstreamPkgPath) || !fs.existsSync(localPkgPath)) return false

  const upstreamPkg = JSON.parse(fs.readFileSync(upstreamPkgPath, 'utf8'))
  const localPkg = JSON.parse(fs.readFileSync(localPkgPath, 'utf8'))
  const workspaceVersions = loadWorkspaceVersions(upstreamRoot)

  const nextDeps = {}
  for (const [name, spec] of Object.entries(upstreamPkg.dependencies || {})) {
    if (typeof spec === 'string' && spec.startsWith('workspace:')) {
      const resolved = workspaceVersions[name]
      if (!resolved) continue
      const prefix = spec === 'workspace:~' ? '~' : '^'
      nextDeps[name] = `${prefix}${resolved}`
    } else {
      nextDeps[name] = spec
    }
  }

  const prevJson = JSON.stringify(localPkg.dependencies || {})
  const nextJson = JSON.stringify(nextDeps)
  if (prevJson === nextJson) return false

  localPkg.dependencies = nextDeps
  fs.writeFileSync(localPkgPath, JSON.stringify(localPkg, null, 2) + '\n', 'utf8')
  return true
}

function replaceOrThrow(content, pattern, replacement, label) {
  if (!pattern.test(content)) {
    throw new Error(`Could not apply mod patch: ${label}`)
  }
  return content.replace(pattern, replacement)
}

function preserveLocalVersion(prevContent, nextContent, varName) {
  const rx = new RegExp(`const ${varName} = \\[(\\d+),\\s*(\\d+),\\s*(\\d+)\\]`)
  const prevMatch = prevContent.match(rx)
  const nextMatch = nextContent.match(rx)
  if (!prevMatch || !nextMatch) return nextContent
  const prevRev = Number(prevMatch[3])
  const nextRev = Number(nextMatch[3])
  if (prevRev > nextRev) {
    return nextContent.replace(rx, `const ${varName} = [${prevMatch[1]}, ${prevMatch[2]}, ${prevMatch[3]}]`)
  }
  return nextContent
}

function mergeBarrelExports(localPrev, upstreamContent, modOnlySet, rel) {
  let out = upstreamContent
  const dir = path.posix.dirname(rel)
  const exportRe = /^export\s+\*\s+from\s+['"](\.[^'"]+)['"];?\s*$/gm
  const toAdd = []
  let match
  while ((match = exportRe.exec(localPrev)) !== null) {
    const specifier = match[1]
    const resolved = path.posix.normalize(path.posix.join(dir === '.' ? '' : dir, specifier))
    if (modOnlySet.has(resolved) || modOnlySet.has(`${resolved}/index.js`)) {
      if (!out.includes(specifier)) {
        toAdd.push(`export * from '${specifier}';`)
      }
    }
  }
  if (toAdd.length > 0) {
    out = out.trimEnd() + '\n' + toAdd.join('\n') + '\n'
  }
  return out
}

function patchDefaultsIndex(content) {
  let out = content
  if (!out.includes('GROUP_METADATA:')) {
    out = replaceOrThrow(
      out,
      /(USER_DEVICES:\s*5\s*\*\s*60[^\n]*\n\};)/,
      'USER_DEVICES: 5 * 60,\n    GROUP_METADATA: 5 * 60\n};\nexport const NO_GROUP_METADATA_CACHE = async () => undefined;',
      'Defaults/index.js GROUP_METADATA'
    )
  }
  out = out.replace(/cachedGroupMetadata:\s*async\s*\(\)\s*=>\s*undefined,/, 'cachedGroupMetadata: NO_GROUP_METADATA_CACHE,')
  return out
}

function patchNewsletterJs(content) {
  let out = content
  if (out.includes('newsletterSendPollVote')) return out
  out = replaceOrThrow(
    out,
    /^(import )/,
    "import { createHash } from 'crypto';\n$1",
    'Socket/newsletter.js crypto import'
  )
  out = replaceOrThrow(
    out,
    /(newsletterDelete:\s*async\s*\(jid\)\s*=>\s*\{[\s\S]*?\}\s*)(\n\s*\};\s*\n\};)/,
    `$1,
        newsletterSendPollVote: async (jid, parentServerId, options) => {
            const names = Array.isArray(options) ? options : [options];
            const votes = names.map(name => ({
                tag: 'vote',
                attrs: {},
                content: createHash('sha256')
                    .update(String(name), 'utf-8')
                    .digest()
            }));
            const messageId = generateMessageTag();
            await query({
                tag: 'message',
                attrs: {
                    to: jid,
                    id: messageId,
                    type: 'poll',
                    server_id: String(parentServerId)
                },
                content: [
                    {
                        tag: 'meta',
                        attrs: { polltype: 'vote' }
                    },
                    {
                        tag: 'votes',
                        attrs: {},
                        content: votes
                    }
                ]
            });
            return { id: messageId };
        }$2`,
    'Socket/newsletter.js newsletterSendPollVote'
  )
  return out
}

function patchMessagesSendJs(content) {
  let out = content
  if (out.includes('makeGroupMetadataCache')) return out
  out = replaceOrThrow(
    out,
    /import\s*\{\s*DEFAULT_CACHE_TTLS,\s*WA_DEFAULT_EPHEMERAL\s*\}\s*from\s*'\.\.\/Defaults\/index\.js';/,
    "import { DEFAULT_CACHE_TTLS, NO_GROUP_METADATA_CACHE, WA_DEFAULT_EPHEMERAL } from '../Defaults/index.js';",
    'Socket/messages-send.js Defaults import'
  )
  out = replaceOrThrow(
    out,
    /(import\s*\{\s*getUrlInfo\s*\}\s*from\s*'\.\.\/Utils\/link-preview\.js';)/,
    "import { makeGroupMetadataCache } from '../Utils/group-metadata-cache.js';\n$1",
    'Socket/messages-send.js group-metadata-cache import'
  )
  out = replaceOrThrow(
    out,
    /(const devicesMutex = makeMutex\(\);)/,
    `$1
    const groupMetadataCache = makeGroupMetadataCache({
        fetch: groupMetadata,
        external: cachedGroupMetadata === NO_GROUP_METADATA_CACHE ? undefined : cachedGroupMetadata,
        logger,
        ttlSeconds: DEFAULT_CACHE_TTLS.GROUP_METADATA
    });
    ev.on('groups.update', updates => {
        for (const update of updates) {
            if (!update.id) {
                continue;
            }
            if (Array.isArray(update.participants)) {
                groupMetadataCache.remember(update);
            }
            else {
                groupMetadataCache.invalidate(update.id);
            }
        }
    });
    ev.on('group-participants.update', ({ id }) => {
        groupMetadataCache.invalidate(id);
    });
    const invalidatingGroupMetadata = (mutate) => async (jid, ...args) => {
        try {
            return await mutate(jid, ...args);
        }
        finally {
            groupMetadataCache.invalidate(jid);
        }
    };
    const groupToggleEphemeralInvalidating = invalidatingGroupMetadata(groupToggleEphemeral);`,
    'Socket/messages-send.js groupMetadataCache setup'
  )
  out = replaceOrThrow(
    out,
    /\(async\s*\(\)\s*=>\s*\{\s*let groupData = useCachedGroupMetadata && cachedGroupMetadata \? await cachedGroupMetadata\(jid\) : undefined;?[\s\S]*?return groupData;\s*\}\)\(\),/,
    `(async () => {
                        if (isStatus) {
                            return undefined;
                        }
                        const groupData = await groupMetadataCache.get(jid, { fresh: !useCachedGroupMetadata });
                        if (groupData && Array.isArray(groupData?.participants)) {
                            logger.trace({ jid, participants: groupData.participants.length }, 'using cached group metadata');
                        }
                        return groupData;
                    })(),`,
    'Socket/messages-send.js relayMessage groupMetadataCache'
  )
  out = replaceOrThrow(
    out,
    /(if\s*\(!config\.userDevicesCache && userDevicesCache\.close\)\s*\{\s*userDevicesCache\.close\(\);\s*\})/,
    '$1\n        groupMetadataCache.close();',
    'Socket/messages-send.js close cache'
  )
  out = replaceOrThrow(
    out,
    /(return\s*\{\s*\.\.\.sock,\s*)(userDevicesCache,)/,
    `$1groupMetadata: (jid, options) => groupMetadataCache.get(jid, options),
        groupParticipantsUpdate: invalidatingGroupMetadata(sock.groupParticipantsUpdate),
        groupUpdateSubject: invalidatingGroupMetadata(sock.groupUpdateSubject),
        groupUpdateDescription: invalidatingGroupMetadata(sock.groupUpdateDescription),
        groupSettingUpdate: invalidatingGroupMetadata(sock.groupSettingUpdate),
        groupToggleEphemeral: groupToggleEphemeralInvalidating,
        groupMemberAddMode: invalidatingGroupMetadata(sock.groupMemberAddMode),
        groupJoinApprovalMode: invalidatingGroupMetadata(sock.groupJoinApprovalMode),
        groupRequestParticipantsUpdate: invalidatingGroupMetadata(sock.groupRequestParticipantsUpdate),
        groupRevokeInvite: invalidatingGroupMetadata(sock.groupRevokeInvite),
        groupLeave: invalidatingGroupMetadata(sock.groupLeave),
        $2`,
    'Socket/messages-send.js return groupMetadata'
  )
  return out
}

function patchUtilsMessagesJs(content) {
  let out = content
  if (out.includes('getVideoMetadata')) return out
  out = replaceOrThrow(
    out,
    /(from\s*'\.\/messages-media\.js';)/,
    "$1\nimport { getVideoMetadata } from './video-metadata.js';",
    'Utils/messages.js video-metadata import'
  )
  out = replaceOrThrow(
    out,
    /const requiresDurationComputation = mediaType === 'audio' && typeof uploadData\.seconds === 'undefined';\s*const requiresThumbnailComputation =[\s\S]*?const requiresOriginalForSomeProcessing = requiresDurationComputation \|\| requiresThumbnailComputation;/,
    `const requiresDurationComputation = (mediaType === 'audio' || mediaType === 'video') && typeof uploadData.seconds === 'undefined';
    const requiresThumbnailComputation = (mediaType === 'image' || mediaType === 'video') && typeof uploadData['jpegThumbnail'] === 'undefined';
    const requiresVideoDimensions = mediaType === 'video' && (typeof uploadData.width === 'undefined' || typeof uploadData.height === 'undefined');
    const requiresWaveformProcessing = mediaType === 'audio' && uploadData.ptt === true && typeof uploadData.waveform === 'undefined';
    const requiresAudioBackground = options.backgroundColor && mediaType === 'audio' && uploadData.ptt === true;
    const requiresOriginalForSomeProcessing = requiresDurationComputation || requiresThumbnailComputation || requiresVideoDimensions;`,
    'Utils/messages.js requiresVideoDimensions'
  )
  out = replaceOrThrow(
    out,
    /if\s*\(requiresDurationComputation\)\s*\{\s*uploadData\.seconds = await getAudioDuration\(originalFilePath\);\s*logger\?\.debug\('computed audio duration'\);\s*\}/,
    `if (requiresDurationComputation || requiresVideoDimensions) {
                    if (mediaType === 'video') {
                        const { seconds, width, height } = await getVideoMetadata(originalFilePath, logger);
                        if (requiresDurationComputation && seconds) {
                            uploadData.seconds = seconds;
                        }
                        if (requiresVideoDimensions && width && height) {
                            uploadData.width = width;
                            uploadData.height = height;
                        }
                        logger?.debug({ seconds, width, height }, 'read video metadata');
                    }
                    else if (requiresDurationComputation) {
                        uploadData.seconds = await getAudioDuration(originalFilePath);
                        logger?.debug('computed audio duration');
                    }
                }`,
    'Utils/messages.js getVideoMetadata call'
  )
  return out
}

const upstreamFiles = walkJsFiles(UPSTREAM_LIB_DIR)
const upstreamSet = new Set(upstreamFiles.map((f) => f.rel))
const localFiles = walkJsFiles(TARGET_LIB_DIR)
const modOnlySet = new Set(localFiles.filter((f) => !upstreamSet.has(f.rel)).map((f) => f.rel))

const patches = {
  'Defaults/index.js': patchDefaultsIndex,
  'Socket/newsletter.js': patchNewsletterJs,
  'Socket/messages-send.js': patchMessagesSendJs,
  'Utils/messages.js': patchUtilsMessagesJs
}

let copied = 0
let patched = 0

for (const { full, rel } of upstreamFiles) {
  const dest = path.join(TARGET_LIB_DIR, ...rel.split('/'))
  const prevContent = fs.existsSync(dest) ? fs.readFileSync(dest, 'utf8') : ''
  fs.mkdirSync(path.dirname(dest), { recursive: true })

  let content = fs.readFileSync(full, 'utf8')
  content = content.replace(/\n\/\/# sourceMappingURL=.*$/m, '')

  if (rel === 'Defaults/index.js') {
    content = preserveLocalVersion(prevContent, content, 'version')
  } else if (rel === 'Utils/generics.js') {
    content = preserveLocalVersion(prevContent, content, 'baileysVersion')
  }

  if (rel === 'index.js' || rel.endsWith('/index.js')) {
    content = mergeBarrelExports(prevContent, content, modOnlySet, rel)
  }

  if (patches[rel]) {
    content = patches[rel](content)
    patched += 1
  }

  fs.writeFileSync(dest, content, 'utf8')
  execFileSync(process.execPath, ['--check', dest], { stdio: 'inherit' })
  copied += 1
}

const depsUpdated = syncDependencies(UPSTREAM_ROOT, UPSTREAM_BAILEYS_DIR)
console.log(`Synced ${copied} upstream JS file(s), reapplied ${patched} mod overlay(s), preserved ${modOnlySet.size} mod-only file(s), deps updated: ${depsUpdated}.`)
