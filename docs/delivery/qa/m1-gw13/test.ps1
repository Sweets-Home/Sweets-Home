# From the repository root with the local image already installed.
$ErrorActionPreference='Stop'
$name='ocp-gw-'+[guid]::NewGuid().ToString('N')
$id=docker run --pull=never -d --name $name -p 127.0.0.1::5432 -e POSTGRES_HOST_AUTH_METHOD=trust postgis/postgis:16-3.4
if($LASTEXITCODE -or $id -notmatch '^[0-9a-f]{64}$'){throw 'start failed'}
try {
  $binding=docker port $id 5432/tcp
  if($binding -notmatch '^127\.0\.0\.1:(\d+)$'){throw 'binding'}
  $env:DATABASE_URL_TEST_ADMIN="postgres://postgres@127.0.0.1:$($Matches[1])/postgres"
  $env:KEEP_TEST_DB='1'
  $env:APP_ENV='test'
  $env:PAYMENT_PROVIDER='fake'
  for($i=0;$i -lt 60;$i++){
    docker exec $id pg_isready -q -h 127.0.0.1 -U postgres
    if(!$LASTEXITCODE){break}
    Start-Sleep -Seconds 1
  }
  if($i -eq 60){throw 'unavailable'}
  Push-Location apps/api
  try {
    node ../../node_modules/vitest/vitest.mjs run test/approvals.test.ts test/remedies.test.ts
    $code=$LASTEXITCODE
  } finally { Pop-Location }
}finally{docker stop $id|Out-Null}
exit $code
