// The only GitHub API calls the HQ may make, and only for its own repository.
// No merges, no file contents, no secrets, no deleting issues.
const RULES = [
  ['GET', /^\/issues$/],
  ['POST', /^\/issues$/],
  ['GET', /^\/issues\/comments$/],
  ['GET', /^\/issues\/\d+$/],
  ['PATCH', /^\/issues\/\d+$/],
  ['GET', /^\/issues\/\d+\/comments$/],
  ['POST', /^\/issues\/\d+\/comments$/],
  ['POST', /^\/issues\/\d+\/labels$/],
  ['DELETE', /^\/issues\/\d+\/labels\/[^/]+$/],
  ['GET', /^\/labels$/],
  ['GET', /^\/actions\/workflows$/],
];

export function allowed(method, path, repo) {
  if (typeof path !== 'string' || path.includes('..') || path.includes('//')) return false;
  const prefix = '/repos/' + repo.toLowerCase();
  const p = path.split('?')[0];
  if (!p.toLowerCase().startsWith(prefix + '/')) return false;
  const rest = p.slice(prefix.length);
  return RULES.some(([m, re]) => m === method.toUpperCase() && re.test(rest));
}
