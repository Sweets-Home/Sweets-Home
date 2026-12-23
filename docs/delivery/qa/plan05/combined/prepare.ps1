# Run in a separate PowerShell 7 process at the repository root.
# Writes only unreferenced Git objects. Never check out or publish this disposable commit.
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$base = '985d49e66b418031fa295596ba6397ab098cc2b2'
$heads = @(
  '8dbf05f9e1a290739c2afc06ab2ca5c310804bd8'
  'dd507beda1b2566e2885ba18f5054419b8c96d88'
  'dc18f18ec6e528719a8cbb818954ce64ae6a3b3d'
)
$trees = @(
  '100a2040a1c0abe337f87d6c20351276047a5fdd'
  '0c3ad5c0fb0edd6b7dbf4de4a16d71eb4cf159d4'
  'a2f64a867e5c44a97ec2e2730692c43ba145776d'
)
$env:GIT_AUTHOR_NAME = $env:GIT_COMMITTER_NAME = 'Synthetic QA'
$env:GIT_AUTHOR_EMAIL = $env:GIT_COMMITTER_EMAIL = 'qa@example.invalid'
$env:GIT_AUTHOR_DATE = $env:GIT_COMMITTER_DATE = '2026-12-23T09:00:00Z'
$parent = $base
for ($i = 0; $i -lt $heads.Length; $i++) {
  $head = $heads[$i]
  if ((git rev-parse "$head^") -cne $base) { throw "Unexpected base for $head" }
  $tree = git merge-tree --write-tree $parent $head
  if ($tree -isnot [string] -or $tree -cne $trees[$i]) { throw "Unexpected merge tree for $head" }
  $parent = git commit-tree $tree -p $parent -p $head -m 'P05-20 disposable integration rehearsal'
  if ((git rev-parse "$parent^{tree}") -cne $trees[$i]) { throw 'Tree verification failed' }
}
Write-Output $parent
