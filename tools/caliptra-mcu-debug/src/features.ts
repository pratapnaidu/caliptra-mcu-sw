export function parseRuntimeFeatures(toml: string): string[] {
  const features = new Set<string>();
  let inFeatures = false;

  for (const rawLine of toml.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith("[") && line.endsWith("]")) {
      inFeatures = line === "[features]";
      continue;
    }
    if (!inFeatures || line.startsWith("#") || line.length === 0) {
      continue;
    }

    const match = /^([A-Za-z0-9_-]+)\s*=/.exec(line);
    if (match?.[1].startsWith("test-")) {
      features.add(match[1]);
    }
  }

  return [...features].sort();
}
