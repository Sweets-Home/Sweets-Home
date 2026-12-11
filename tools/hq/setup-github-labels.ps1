# Creates (or updates) the labels the Sweets@Home shared task list uses.
# Run once, after `gh auth login`:  powershell -File tools/hq/setup-github-labels.ps1
$repo = 'Sweets-Home/Sweets-Home'
$labels = @(
  @('hq:task',            '7b4e33', 'Task on the Sweets@Home HQ board'),
  @('hq:config',          '5b3a29', 'Pinned HQ team config: departments, skills, resources'),
  @('hq:monitor',         '2f6f9f', 'Pinned HQ monitor issue where Rasid''s reports are posted'),
  @('status:waiting',     'c9b9a8', 'Blocked on a dependency or a founder action'),
  @('status:ready',       '2f81f7', 'Can be claimed'),
  @('status:in-progress', 'f0b04a', 'Claimed by an agent run'),
  @('status:in-review',   '7a4b9e', 'Pull request open, waiting for independent review'),
  @('status:merged',      '137a6a', 'Merged into main'),
  @('status:verified',    '0b5d1e', 'QA recorded evidence on the integrated build'),
  @('run:claude',         'd97757', 'Run with Claude'),
  @('run:codex',          '10a37f', 'Run with Codex'),
  @('priority:P0',        'b60205', 'Blocker: security, money or data integrity, failing build'),
  @('priority:P1',        'd93f0b', 'Launch essential'),
  @('priority:P2',        'fbca04', 'Improvement'),
  @('priority:P3',        'c5def5', 'Expansion')
)
foreach ($a in 'atlas','rami','noor','maya','omar','kareem','zain','lina','nabil','salma','yara','hadi','reem','sami','rasid') {
  $labels += ,@("agent:$a", 'ededed', "Assigned to the $a role (.claude/agents/)")
}
foreach ($l in $labels) {
  gh label create $l[0] --repo $repo --color $l[1] --description $l[2] --force
  if ($LASTEXITCODE -ne 0) { Write-Error "Could not create label $($l[0])"; exit 1 }
}
Write-Output "Created or updated $($labels.Count) labels on $repo."
