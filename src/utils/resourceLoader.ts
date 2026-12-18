// Copyright 2025 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

import {AsyncLocalStorage} from 'node:async_hooks';

export type ResourceLoader = (url: string) => Promise<string>;

const resourceLoaderStorage = new AsyncLocalStorage<ResourceLoader>();
export const routedResourceLoader: ResourceLoader = async (url: string) => {
  const loadResource = resourceLoaderStorage.getStore();
  if (loadResource === undefined) {
    throw new Error(
      'No active MCP context is available to load this resource.',
    );
  }
  return await loadResource(url);
};

export async function runWithResourceLoader<T>(
  loadResource: ResourceLoader,
  operation: () => Promise<T>,
): Promise<T> {
  return await resourceLoaderStorage.run(loadResource, operation);
}
