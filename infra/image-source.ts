/**
 * Where the serving pod's image comes from.
 *
 * `build`: the stack builds `Dockerfile` and pushes it through Alchemy's
 * Deployment helper, the scaled-to-zero image publisher in infra/workload.ts.
 * The kind registry on `live`, `PROD_REGISTRY` on `prod`.
 *
 * `external`: stage `prod` with `PROD_IMAGE` set, normally the image CI pushed
 * for a commit (`ghcr.io/<owner>/<app>:<full sha>`). Nothing is built and the
 * publisher is not in the plan. `PROD_IMAGE_PULL_SECRET` names a
 * `kubernetes.io/dockerconfigjson` Secret in the app namespace for a private
 * package.
 *
 * Only `prod` reads these variables, and only from the shell: the stack does
 * not load `.env` for prod. Every other stage builds, whatever is exported.
 */
export type ImageSource =
  | { readonly kind: 'build' }
  | { readonly kind: 'external'; readonly image: string; readonly pullSecret: string | undefined }

export class ImageSourceError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ImageSourceError'
  }
}

// The reference grammar from github.com/distribution/reference, with the
// registry host required and a tag or digest required. A bare `name:tag`
// would resolve against Docker Hub, and an untagged name means `latest`.
const DOMAIN_COMPONENT = '(?:[a-zA-Z0-9]|[a-zA-Z0-9][a-zA-Z0-9-]*[a-zA-Z0-9])'
const DOMAIN = `${DOMAIN_COMPONENT}(?:\\.${DOMAIN_COMPONENT})*(?::[0-9]+)?`
const PATH_COMPONENT = '[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*'
const TAG = '[\\w][\\w.-]{0,127}'
const DIGEST = 'sha256:[a-f0-9]{64}'
const IMAGE_REF = new RegExp(
  `^(${DOMAIN})/${PATH_COMPONENT}(?:/${PATH_COMPONENT})*(?:(?::${TAG})(?:@${DIGEST})?|@${DIGEST})$`,
)

/** A Secret name is a DNS-1123 subdomain. */
const SECRET_NAME = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$/

export function resolveImageSource(stage: string, env: Readonly<Record<string, string | undefined>>): ImageSource {
  if (stage !== 'prod') return { kind: 'build' }

  const image = env.PROD_IMAGE
  const pullSecret = env.PROD_IMAGE_PULL_SECRET
  if (image === undefined) {
    if (pullSecret !== undefined) {
      throw new ImageSourceError('PROD_IMAGE_PULL_SECRET is set without PROD_IMAGE. It only applies to an external image.')
    }
    return { kind: 'build' }
  }
  assertImageRef(image)

  if (pullSecret !== undefined) assertSecretName(pullSecret)

  return { kind: 'external', image, pullSecret }
}

export function assertImageRef(image: string): void {
  if (image.trim().length === 0) throw new ImageSourceError('PROD_IMAGE is set but empty.')
  if (/\s/.test(image)) throw new ImageSourceError(`PROD_IMAGE '${image}' contains whitespace.`)
  const match = IMAGE_REF.exec(image)
  const host = match?.[1]
  // The first path segment has to look like a registry host, not a Docker Hub user.
  if (match === null || host === undefined || !(host.includes('.') || host.includes(':') || host === 'localhost')) {
    throw new ImageSourceError(
      `PROD_IMAGE '${image}' is not an image reference with a registry and a tag or digest ` +
        '(for example ghcr.io/<owner>/<app>:<sha> or ghcr.io/<owner>/<app>@sha256:<digest>).',
    )
  }
}

function assertSecretName(name: string): void {
  if (name.trim().length === 0) throw new ImageSourceError('PROD_IMAGE_PULL_SECRET is set but empty.')
  if (name.length > 253 || !SECRET_NAME.test(name)) {
    throw new ImageSourceError(`PROD_IMAGE_PULL_SECRET '${name}' is not a valid Secret name.`)
  }
}
