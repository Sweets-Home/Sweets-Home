"""Render the explicit milestone evidence assessment. No application/database/device actions."""
from pathlib import Path
import json, re
HERE=Path(__file__).resolve().parent
ROOT=HERE.parents[3]
MAIN='19eea628ec2a384b3d2021899e956678d8db675c'
CI='[current-main CI](automated/current-main-ci.json)'
S='[nine scenarios](automated/2026-12-10T05-47-16-425Z-scenarios.json)'
W='[W6](automated/w6/49c8d695-3b2d-4c03-93b8-03e574c15691/results.json)'
P='[P1 retest](../p1-fixes-2026-12-09/retest/RESULTS.md)'
K='[keyboard](automated/keyboard/results.json)'
T='[fresh tabs](automated/tabs-results.json)'
M='main 19eea628; hosted Linux PG16/fake; local Windows Node24.21 PG16/PostGIS fake'
OLD='Recorded historical build only; candidate 418124b3 + exact P1 blobs where cited; Samsung Android17/Chromium'
rows=[]
def add(id,expected,actual,evidence,status,gap,build=M,mandatory=True):
    rows.append(dict(id=id,expected=expected,actual=actual,evidence=evidence,build_environment=build,status=status,gap=gap,mandatory=mandatory))

road=(ROOT/'docs/superpowers/plans/2026-11-19-00-roadmap.md').read_text(encoding='utf-8')
register={line.split('|')[1].strip():line.split('|')[2].strip() for line in road.splitlines() if re.match(r'\| A\d\d \|',line)}
assert len(register)==12
add('M00','Mobile-initiated sandbox purchase visible on web, one inventory movement and one balanced maker payable after provider replay.',
    'Current-main browser/API proves money, stock and replay; current-main physical native initiation and complete cross-client proof are not established.',S+'; '+W+'; '+P,'PARTIAL','H01/H03/H04/H09; mandatory definition remains open.')
facts={
'A01':('Current-main CI ran real owned recovery CLI 14/14; old integrated browser/profile/phone observations retained. P1 native EN/AR cold receipt passed only on patched older runtime.',CI+'; '+P+'; [A01 history](../evidence/A01.md)','PARTIAL','H01: controlled native in-flight crash and pre/post-commit auth expiry; mobile/web simultaneous claim/repeat and pending-maker OPS forks; installed no-randomUUID image; outage UI; fresh current-main client equivalence.'),
'A02':('Current-main cancellation/dispatch API regressions pass; S3 free cancel has zero fake calls. Earlier native/web free cancel and full maker refund were observed; the dispatch-race views were not replayed on current clients.',CI+'; '+S+'; [first QA](../android-e2e-2026-12-09/RESULTS.md)','PARTIAL','H01/H05: actual mobile/web cancellation-requested convergence across both dispatch barriers and restart/provider-cancel forks.'),
'A03':('Current-main deadline/lock/late-success tests and S4 pass. Saved P1 cancel/fail deadlines stay equal; that candidate runtime is not the complete current main.',CI+'; '+S+'; '+P,'PARTIAL','H01: integrated mobile/web/maker cutoff, late success/refund and no-Retry views, with server timestamps and actual lock waiter traces for each specified fork.'),
'A04':('Current-main Stripe-route and deadline tests pass. Four real Stripe TEST native/browser Cancel/Fail cases preserve original PaymentIntent/deadline, one attempt and zero captures on candidate runtime.',CI+'; '+P,'PARTIAL','H01/H04/H09: current-main native/web successful same-charge bank completion, safe replacement after definite failure, late/unknown/cancel states and account scope. Do not substitute old candidate observations for a whole current-main case.'),
'A05':('Current-main fee revision, failed refund reservation and remedy tests pass; S6 passes. Existing $0.91/$0.70/$0.75 and reserve/resend expectations are not accompanied by all live role-scoped client views.',CI+'; '+S,'PARTIAL','H05: buyer/maker/staff UI + matched journal/observation traces for both fee directions, A→B→A confirmation, 1200 reserved/920 remaining, resend and shared-allocator races.'),
'A06':('Current-main approvals/remedies/market isolation tests pass, including distinct people and revision changes. S6 confirms owed cash plus aggregate goodwill logic.',CI+'; '+S,'PARTIAL','H05/H07: actual staff/buyer/maker views, all exact cash thresholds, dual-role rejection, current terms and outside-market nondisclosure; Product/Finance disposition for goodwill above 25000 remains unrecorded.'),
'A07':('Current-main W6 two-maker web checkout captures only accepting A=1908 and declines B with no attempt. Historical phone two-maker/fresh-consent observations and patched receipt retest retained.',W+'; '+P+'; [A07 history](../evidence/A07.md)','PARTIAL','H02/H03/H09: phone-initiated current-main basket, combined 3710 fixture, all changed price/allergen/cross-contact/pickup forks, original-card revisions and concurrent revision consent; same-total alone is insufficient.'),
'A08':('Founder Task16a real Stripe proof remains valid as a prerequisite. Candidate native/browser Stripe UI and refunds exist; current-main W6 money journeys use fake provider.',P+'; [founder proof](../../handoffs/F5-PROOF.md)','PARTIAL','H04: both founders execute complete actual Stripe TEST $20 phone + $20 web maker-cancel demo, 2120/1680, one full refund, signed replay and actual balance-transaction reconciliation. Do not repeat completed Task16a solely for this audit.'),
'A09':('Current-main S2.1–S2.3 each submit/settle 100 independent buyers with one held order and one commit; S3 passes. Stronger current-main strict identity/pressure driver stops at required pressure assertion; no trial is accepted from it.',S+'; [strict error](automated/strict-a09.stderr.txt)','PARTIAL','G01/H03: resolve strict pressure instrumentation without weakening assertion; preserve historical 300-reference evidence as historical. Current-main exact release/reply/timing and bilingual/device comparison still need integrated evidence.'),
'A10':('Current-main handoff API tests and S5 pass. W6 code pickup earns 1680 once. Historical Arabic leading-zero, lockout and independent-confirmation device records retained.',CI+'; '+S+'; '+W+'; [A10 history](../evidence/A10.md)','PARTIAL','H03/H05: second tester completes purchase/pickup with screen reader alone; current native digit/lock/unlock/support-review/two-party/code race views; iPhone/VoiceOver.'),
'A11':('Current-main CI jobs/kernel/resilience checks pass. Prior Linux owned genuine pending-job fenced restore and fake recovery remain supporting evidence; Windows launcher defects were recorded previously.',CI+'; [restore history](../cto19-owned-restore-2026-12-03.md); [Windows record](../a11-leases-restore-2026-12-03.md)','PARTIAL','G02/H06: accepted current standalone genuine-charge/refund/event restore artifact, both normal entrypoints and external probe/control totals, frontend readback and founder rehearsal. Unfixed Windows import/stop limitations are not waived.'),
'A12':('Current-main reconciliation and authority tests pass, including local-day/late-observation scope; S7 one-cent exception resolves once. Full staff/client day/import UI was not executed in this audit.',CI+'; '+S,'PARTIAL','H05: current staff UI on 23/25-hour DST days, late reports and later-day import/re-run, FIN ownership/explanation, attribution restrictions and buyer nondisclosure.')}
for id in register: add(id,register[id],*facts[id])

exitblock=road.split('Concrete exit evidence',1)[1].split('Items 9–11',1)[0]
exits=re.findall(r'^\d+\. (.+)$',exitblock,re.M); assert len(exits)==14
exitfacts=[
('S1 verifies 2120 charge, 1680 payable, one capture/commit and ten signed deliveries; current W6 confirms receipt/pickup/earnings.',S+'; '+W,'PASS','Bounded automated financial result only; M00/A08 still require native and real-provider proof.'),
('Three 100-buyer current-main scenario trials pass; strict pressure driver not accepted.',S+'; [strict error](automated/strict-a09.stderr.txt)','PARTIAL','G01 and A09 client/pressure gaps.'),
('S3 and current maker queue tests pass; older phone/web timing observations retained.',S+'; '+CI,'PARTIAL','H01/H03: current physical boundary views and both clients.'),
('S4 and current retry/late-capture tests pass with one refund.',S+'; '+CI,'PASS','Bounded backend condition; complete A03 client evidence remains open.'),
('S5, API handoff and W6 code pickup pass; duplicate/two-party API checks pass.',S+'; '+CI+'; '+W,'PARTIAL','H03: independent human AT purchase and current native other-party/race views.'),
('S7 keeps one-cent break owned then explains once under Finance.',S+'; '+CI,'PASS','Current automated backend result; A12 staff UI remains open.'),
('Older full Linux drill and current CI resilience pass; no accepted current standalone Windows drill artifact.',CI+'; [A11](../evidence/A11.md)','PARTIAL','G02/H06; full control-total/outbound/founder proof still pending.'),
('Current W6 compares same web order in EN/AR, with axe/narrow RTL checks; phone comparison is from older candidate.',W+'; '+P,'PARTIAL','H03/H09: same current-main order in native and web both locales.'),
('Current main owned recovery CLI passed 14/14; historical phone forced-close and airplane mode are bounded older evidence.',CI+'; [A01](../evidence/A01.md)','PARTIAL','H01/H09: native controlled in-flight fault with 2 in stock.'),
('Current payment dispatch/cancel regressions pass; live current client barrier views absent.',CI,'PARTIAL','H01: current both sides of dispatch and cancellation state convergence.'),
('Current W6 web two-maker result passes; actual native/browser bank deadline cases passed on patched candidate; native initiation on current main absent.',W+'; '+P,'PARTIAL','H01/H02/H09: actual phone submit, new-card retry and successful same-charge bank proof on integrated current build.'),
('Current API/client regressions and owned recovery pass; historical phone→web warning observed. Controlled native sign-in expiry remains absent.',CI+'; [A01](../evidence/A01.md)','PARTIAL','H01: pre/post-commit native expiry, claim/repeat and same purchase IDs.'),
('Current S6 and remedy/refund/fee tests pass; actual role-scoped UI and final policy evidence incomplete.',S+'; '+CI,'PARTIAL','H05/H07: all A05/A06 forks and appropriate decision record.'),
('Real Stripe prerequisite and narrower UI checks preserved; whole two-founder day30 financial demo not recorded.',P+'; [proof](../../handoffs/F5-PROOF.md)','BLOCKED','H04 mandatory founder execution and actual reconciliation, not fake W6.')]
for n,(expected,fact) in enumerate(zip(exits,exitfacts),1): add(f'E{n:02}',expected,*fact)

planfiles=['2026-11-19-01-server-core-ready-pickup.md','2026-11-19-02-mobile-web-clients-slice.md']
planfacts=[[
('Clean hosted current-main checkout/install/test on a separate GitHub runner is green; second human setup attestation not supplied.',CI,'PARTIAL','H07b: mandatory independent engineer clean setup/test on a second machine with dated attestation; current CI does not replace that execution.'),
('Fresh current-main JSON contains all nine S1–S7 checks true, three S2 trials; automatic A01–A12 dispositions remain pending.',S,'PASS','Do not turn pending case dispositions into passes.'),
('This matrix records all A01–A12, with material gaps and no whole-case pass.', '[ACCEPTANCE-MATRIX.json](ACCEPTANCE-MATRIX.json)','BLOCKED','All A01–A12 mandatory evidence must be completed and independently accepted.'),
('No accepted current standalone restore pass JSON; historical Linux proof and current CI support exist.',CI+'; [A11](../evidence/A11.md)','PARTIAL','G02/H06; preserve failed Windows record, do not invent pass.'),
('Decision log retains Proposed rows and functional owner roles; no complete dated two-founder review/owner assignment attestation was found. Prior finite test-only approvals are preserved.', '[decision log](../../../decision-log.md)','PARTIAL','H07: record seen/owner for every Proposed row, without requesting already-supplied unchanged source approvals again.'),
('Current-main remedies and approvals tests pass, S6 confirms owed cash and aggregate goodwill.',CI+'; '+S,'PASS','Live role-scoped views remain A06 gaps; this checkbox is its automated suite.'),
('Accepted founder-run Task16a proof complete; full current portal/adapter account demo and matching evidence remain open.', '[proof](../../handoffs/F5-PROOF.md)','PARTIAL','H08: distinct real-network integrated-adapter contract artifact before H04 day-30 demo. Current suite is offline; preserve completed Task16a proof separately.'),
('Current contracts/API tests and W6 consume stable order, queue, statement, dev-session shapes.',CI+'; '+W,'PASS','Plan02 implementation already exists; no launch acceptance inferred.')], [
('All workspaces pass on exact integrated main in clean hosted CI.',CI,'PASS','None for this automated checkbox.'),
('Unchanged repository W6 completed three real-browser/PG/fake journeys with successful cleanup/retention.',W,'PASS','Windows prerequisite failures retained; not native or actual Stripe proof.'),
('Current recovery CLI 14/14 and source tests pass; physical row12 remains older/missing controlled timing.',CI+'; [A01](../evidence/A01.md)','PARTIAL','H01/H09 current native lost reply/airplane/in-flight case.'),
('Android has partial historical/patched-runtime observations; no complete current iPhone set or second screen-reader tester.',P+'; [device checklist](../../../qa/p1-device-checklist.md)','BLOCKED','H03: full applicable iPhone and Android row sets, row13, exact device/build/tester.'),
('Narrow candidate actual Stripe UI pass retained; current full mobile/web same-account proof incomplete.',P,'PARTIAL','H04/H09 actual current native/web end-to-end.'),
('No signed complete clean-seed day12/day30 two-founder meeting evidence for this integrated main.', '[founder demo](../../../runbooks/founder-demo.md)','BLOCKED','H04/H07; both founders must actually perform and record results.'),
('Historical phone→web duplicate warning recorded; current helper covers server duplicate paths.',CI+'; [A01](../evidence/A01.md)','PARTIAL','H01 current native/web same basket warning and explicit repeat.'),
('Current web W6 and backend support present; no whole current-main A01–A12 client case accepted.',W+'; '+CI,'BLOCKED','H01–H06/H09, all client forks and independent acceptance.'),
('Source packages/i18n/src/ar.ts still declares draft_pending_bilingual_review. No named bilingual signoff claimed.', '[Arabic review](../arabic-copy-review.md)','PASS','Named bilingual approval remains pending for LIVE use only; does not block P1.'),
('Plan03/04 writing is next-step expansion, not performed in this finite QA task.', '[roadmap](../../../superpowers/plans/2026-11-19-00-roadmap.md)','BLOCKED','Non-exit follow-up; do not expand this milestone into later-plan implementation.')]]
for idx,file in enumerate(planfiles):
    text=(ROOT/'docs/superpowers/plans'/file).read_text(encoding='utf-8').split('## Exit checklist',1)[1]
    checks=re.findall(r'^- \[ \] (.+)$',text,re.M)
    assert len(checks)==len(planfacts[idx])
    for n,(expected,fact) in enumerate(zip(checks,planfacts[idx]),1): add(f'P{idx+1:02}.{n:02}',expected,*fact,mandatory=not(idx==1 and n in (9,10)))

device=(ROOT/'docs/qa/p1-device-checklist.md').read_text(encoding='utf-8')
devicechecks={int(line.split('|')[1]):line.split('|')[2].strip() for line in device.splitlines() if re.match(r'\| \d+ \|',line)}
assert len(devicechecks)==26
devfacts=[
('Current W6 web build banner/persona works; physical Android preflight detects Samsung but current-main launch not executed.',W,'PARTIAL','H03/H09; iPhone/native current build banner and sign-in.'),
('Discovery source/current CI covers filtering; W6 browses listings. Historical phone available/sold-out states retained.',CI+'; '+W,'PARTIAL','Current physical paused/sold-out and guest address nondisclosure views on all target devices.'),
('Historical Android review TalkBack only; no current full listing/discover VoiceOver/TalkBack proof.', '[device history](../../../qa/p1-device-checklist.md)','PARTIAL','H03: separate declared/cross-contact/none-declared on both readers.'),
('W6 checks countdown semantic markup and EN/AR; no actual reader-announcement cadence measurement.',W,'PARTIAL','H03: absolute+remaining time and no per-second reader interruption.'),
('Historical phone submission and patched empty-basket maker receipts; current W6 web only.',P+'; '+W,'PARTIAL','H02/H09: current phone submits two makers, A accept/B decline, amounts/actions.'),
('Source/CI recovery covers unresolved state; no controlled native→web→native current unknown-payment sequence.',CI,'PARTIAL','H01: close only while payment unknown, same ID/status on all three views.'),
('Current W6 narrow Arabic web and candidate Samsung receipt layouts pass; not small physical phone or reader/code coverage.',W+'; '+P,'PARTIAL','H03: small phone RTL totals/deadlines/codes and actual focus/announcements.'),
('No current native maximum-font execution; original device font scale read as 1.0 and left unchanged.', '[device attempt](DEVICE-ATTEMPT.md)','BLOCKED','H03/H09: Android 2.0/iOS Larger Text, all controls reachable, restore original settings.'),
('Current keyboard-only persona and Discover navigation/focus executed; full checkout/maker/staff control set is not covered.',K,'PARTIAL','H03: every remaining action, logical cycle/visible focus and no mouse.'),
('W6 order/status text and current presenters display state titles; not audited across all screens/devices.',W+'; '+CI,'PARTIAL','H03: inventory/payment/error/handoff/refund titles without relying on color.'),
('Historical Android wrong-code/fifth-attempt lock retest and current API tests exist.',CI+'; [A10](../evidence/A10.md)','PARTIAL','H03/H09: current native immediate lock message, disabled action and unlock time.'),
('Current owned HTTP recovery CLI passes; historical device airline/force-close did not prove in-flight barrier.',CI+'; [A01](../evidence/A01.md)','PARTIAL','H01: exact two-stock phone network-off and controlled in-flight close/reopen, one order each.'),
('No second tester screen-reader-only full purchase/pickup evidence.', '[device history](../../../qa/p1-device-checklist.md)','BLOCKED','H03 mandatory independent human tester; cannot be passed by axe or automation.'),
('Earlier real Stripe native/browser replacement-card retry passed; current API/component tests pass.',CI+'; [original QA](../android-e2e-2026-12-09/RESULTS.md)','PARTIAL','H01/H04/H09 current native and web deliberate different card after definite failure.'),
('Actual candidate native/browser Stripe Cancel/Fail keep deadline and intent; older success/retry also recorded. Complete current native provider path not rerun.',P+'; [original QA](../android-e2e-2026-12-09/RESULTS.md)','PARTIAL','H04/H09 successful same-charge bank action and safe replacement on current integrated clients.'),
('Historical phone→web warning; current server recovery/claim tests. Native expiry remains missing.',CI+'; [A01](../evidence/A01.md)','PARTIAL','H01 current both directions and before/after-commit auth loss retaining same attempt.'),
('Current W6 maker cancellation/stock confirmation/full refund on web=1590. Earlier native full refund retained.',W+'; [original QA](../android-e2e-2026-12-09/RESULTS.md)','PARTIAL','H04/H09 current maker phone + web; fee statement; actual $20 demo uses 2120.'),
('Historical native and web price-change prompts; current component/API regressions.',CI+'; [A07](../evidence/A07.md)','PARTIAL','H02/H09 current old/new values and no A admission before assent; B independent.'),
('Historical Android Arabic leading-zero entry and cleared Expo storage history; current native cold receipt from patched older base.',P+'; [A10](../evidence/A10.md)','PARTIAL','H03/H09 current installed app Arabic/Western digits and reinstall/empty-storage history in separate safe test profile.'),
('Current owned API recovery finds processing receipt; earlier web empty-storage recovery. Physical full offline/clear-data cross-device sequence absent.',CI+'; [A01](../evidence/A01.md)','PARTIAL','H01 separate test profile only; do not clear existing user app data.'),
('Historical phone/web same-price peanut disclosure and current code tests.',CI+'; [A07](../evidence/A07.md)','PARTIAL','H02/H09 current both real screens with explicit fresh allergen assent, no stale send.'),
('Enabled-Web-Locks current fresh profile passed with separate previews, one purchase and two held maker orders; disabled-feature precondition failed because navigator.locks remained present.',T+'; '+CI,'PARTIAL','H01 exact two-unit and stale-tab/repeat follow-up; runtime property removal alone is not a browser without Web Locks.'),
('Secure-random unit/routing tests pass; no installed native image genuinely missing crypto.randomUUID has been exercised.',CI,'BLOCKED','H09 use a separate supported test image/build, record missing feature and valid submitted UUID; not a browser test.'),
('Lookup-outage recovery covered in client tests; no controlled current physical lookup-only outage proof.',CI,'PARTIAL','H01 block only recent lookup on isolated test backend; no automatic POST until explicit action.'),
('Current fresh-profile enabled-Web-Locks race passed. Actual no-Web-Locks browser condition was not achieved; native removal/prompt forks remain older/test-only.',T+'; [A07](../evidence/A07.md)','PARTIAL','H01/H02/H09 actual feature absence, one cart/order, current native prompt dismissal and fresh consent.'),
('Historical web before-first-review shows both localities; Android observed new town but old/new comparison incomplete.', '[A07](../evidence/A07.md)','PARTIAL','H02/H09 current native first review actual new locality and explicit changed terms; no assumption from total.')]
assert len(devfacts)==26
for n in range(1,27): add(f'D{n:02}',devicechecks[n],*devfacts[n-1],build=M+'; earlier observations remain on their recorded builds')

assert len(rows)==71 and len({r['id'] for r in rows})==71
assert all(r['status'] in ('PASS','PARTIAL','BLOCKED') for r in rows)
payload={'source':MAIN,'authorVerdict':'BLOCKED','notMilestoneComplete':True,
  'meaning':'PASS is bounded to the exact row. Whole A01-A12 require all expectation forks and independent integrated acceptance. Reviewer verdict must be attached to exact PR head/base; author cannot self-accept.',
  'rows':rows}
(HERE/'ACCEPTANCE-MATRIX.json').write_text(json.dumps(payload,ensure_ascii=False,indent=2)+'\n',encoding='utf-8')
def cell(text): return text.replace('|','\\|').replace('\n','<br>')
intro=f'''# First engineering milestone · acceptance matrix

Source under assessment: **`{MAIN}`**, integrated `main` observed 10 December 2026 (America/New_York). **Author disposition: BLOCKED; milestone not complete.** A new independent reviewer must assess this exact evidence PR head/base. Neither this author's statuses, green CI nor the two P1 reports alone accept a whole case.

This register has one row for the overarching milestone definition, each A01–A12 requirement, the 14 roadmap exit items, every Plan01/02 exit checkbox, and all 26 device requirements (**71 rows**). Detailed numbered forks remain binding in [expectations](../expectations.md); gaps below link their unfinished work rather than collapsing them into a pass. The device table's required small/recent Android/iPhone and Chrome plus Safari/Firefox coverage remains incomplete. **P02.09 is live-only Arabic draft control, and P02.10 is a subsequent-plan follow-up; neither expands the P1 exit gate.**

Evidence reuse: [PROVENANCE.json](PROVENANCE.json) compares runtime closures. The P1 candidate's two fixed blobs exactly match main, but 55 scoped production paths differ from its base, including those two fixes. The earlier integrated browser/restore runtime has 83 changed scoped paths. Earlier results are retained at their original scope/build, not promoted to whole current-main passes. New isolated W6/scenario evidence and exact-main CI supply current support. No completed suite was rerun just to increase counts; standalone scenario JSON, full W6, keyboard-only paths and strict pressure traces were genuine missing artifact/environment checks.

PASS = expected result actually observed for this bounded requirement/build; PARTIAL = supporting observations exist but one or more required forks/surfaces/signatures are missing; BLOCKED = mandatory result unavailable or failed prerequisite. **A raw failed test remains a failure in Actual/gap even though the requested acceptance enum has no FAIL.** [Human steps](HUMAN-CHECKS.md) and [gaps](GAPS.md) preserve every remaining obligation. [Machine-readable register](ACCEPTANCE-MATRIX.json).

| ID | Expected result / requirement | Actual observed result | Evidence | Tested build / environment | Status | Gap / remaining evidence |
|---|---|---|---|---|---|---|
'''
out=[intro]
for r in rows: out.append('| '+' | '.join(cell(str(r[k])) for k in ('id','expected','actual','evidence','build_environment','status','gap'))+' |\n')
(HERE/'ACCEPTANCE-MATRIX.md').write_text(''.join(out),encoding='utf-8')
print(json.dumps({'rows':len(rows),'statuses':{s:sum(r['status']==s for r in rows) for s in ('PASS','PARTIAL','BLOCKED')},'mandatoryUnaccepted':[r['id'] for r in rows if r['mandatory'] and r['status']!='PASS']}))
