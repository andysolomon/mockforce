import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { ImageSourceError, resolveImageSource } from './image-source.ts'

const sha = '59cc6ed0f3b1c1f0e7a2f4a8b9c0d1e2f3a4b5c6'
const digest = `sha256:${'a'.repeat(64)}`
const ciImage = `ghcr.io/andysolomon/kind-app:${sha}`

describe('resolveImageSource', () => {
  it('runs PROD_IMAGE on prod, with no publisher', () => {
    assert.deepEqual(resolveImageSource('prod', { PROD_IMAGE: ciImage }), {
      kind: 'external',
      image: ciImage,
      pullSecret: undefined,
    })
  })

  it('builds and pushes on prod when PROD_IMAGE is unset, as before', () => {
    assert.deepEqual(resolveImageSource('prod', {}), { kind: 'build' })
    assert.deepEqual(resolveImageSource('prod', { PROD_REGISTRY: 'ghcr.io/someone' }), { kind: 'build' })
  })

  it('ignores PROD_IMAGE and PROD_IMAGE_PULL_SECRET on live, valid or not', () => {
    for (const env of [
      { PROD_IMAGE: ciImage },
      { PROD_IMAGE: '' },
      { PROD_IMAGE: 'not a ref' },
      { PROD_IMAGE_PULL_SECRET: 'ghcr-pull' },
    ]) {
      assert.deepEqual(resolveImageSource('live', env), { kind: 'build' })
    }
  })

  it('accepts a tag, a digest, or both, and registries with a port', () => {
    for (const image of [
      ciImage,
      `ghcr.io/andysolomon/kind-app@${digest}`,
      `ghcr.io/andysolomon/kind-app:${sha}@${digest}`,
      'localhost:5020/kind-app-image:abc123',
      'registry.example.com:5000/team/sub/app:v1.2.3',
      'docker.io/library/nginx:1.27',
    ]) {
      assert.equal(resolveImageSource('prod', { PROD_IMAGE: image }).kind, 'external', image)
    }
  })

  it('rejects empty, whitespace and malformed references', () => {
    for (const image of [
      '',
      '   ',
      ` ${ciImage}`,
      `${ciImage}\n`,
      'ghcr.io/andysolomon/kind app:abc',
      'ghcr.io/andysolomon/kind-app', // no tag: would mean `latest`
      'andysolomon/kind-app:abc', // no registry host: would mean Docker Hub
      'kind-app:abc',
      'https://ghcr.io/andysolomon/kind-app:abc',
      'ghcr.io/AndySolomon/kind-app:abc', // repository paths are lowercase
      'ghcr.io/andysolomon/kind-app:',
      'ghcr.io/andysolomon/kind-app@sha256:abc',
      'ghcr.io/andysolomon/kind-app:-bad',
    ]) {
      assert.throws(() => resolveImageSource('prod', { PROD_IMAGE: image }), ImageSourceError, JSON.stringify(image))
    }
  })

  it('carries a valid pull secret name and rejects a bad one', () => {
    assert.deepEqual(resolveImageSource('prod', { PROD_IMAGE: ciImage, PROD_IMAGE_PULL_SECRET: 'ghcr-pull' }), {
      kind: 'external',
      image: ciImage,
      pullSecret: 'ghcr-pull',
    })
    for (const name of ['', ' ', 'GHCR', 'ghcr pull', '-ghcr', 'x'.repeat(254)]) {
      assert.throws(
        () => resolveImageSource('prod', { PROD_IMAGE: ciImage, PROD_IMAGE_PULL_SECRET: name }),
        ImageSourceError,
        JSON.stringify(name),
      )
    }
  })

  it('refuses a pull secret without PROD_IMAGE on prod', () => {
    assert.throws(() => resolveImageSource('prod', { PROD_IMAGE_PULL_SECRET: 'ghcr-pull' }), ImageSourceError)
  })
})
