"""Generate a successor matrix from recorded observations, preserving the historical accepted files."""
import collections,copy,datetime,hashlib,json,os,pathlib,re,subprocess
HERE=pathlib.Path(__file__).resolve().parent
ROOT=HERE.parents[3]
OLD=ROOT/'docs/delivery/qa/milestone-1-completion-2026-12-10/qa'
SOURCE='7ff4c9bb187c514ef131e6b14253b9234816982e'
def git(*args): return subprocess.check_output(['git',*args],cwd=ROOT).decode().strip()
def read(name): return json.loads((HERE/name).read_text(encoding='utf-8'))
def write(name,value): (HERE/name).write_text(value,encoding='utf-8')
def relative_link(match):
    title,target=match.groups()
    if target.startswith(('https://','http://')): return match.group(0)
    path,sep,anchor=target.partition('#')
    resolved=(OLD/path).resolve()
    assert resolved.exists(),f'Missing historical evidence: {path}'
    return '['+title+']('+os.path.relpath(resolved,HERE).replace('\\','/')+(sep+anchor if sep else '')+')'
previous=json.loads((OLD/'ACCEPTANCE-MATRIX.json').read_text(encoding='utf-8'))
rows=copy.deepcopy(previous['rows'])
assert len(rows)==71 and len({r['id'] for r in rows})==71
for row in rows:
    row['evidence']=re.sub(r'\[([^\]]*)\]\(([^)]+)\)',relative_link,row['evidence'])
    row['build_environment']+='; assessed for reuse on main7ff4c9bb with bounded deltas in PROVENANCE.json; no earlier run relabeled as a new execution'
    row['review_state']='Final exact-head/current-base independent acceptance pending'
by_id={r['id']:r for r in rows}
def amend(case,actual,evidence,gap,status=None):
    row=by_id[case]
    row['actual']=actual
    row['evidence']+='; '+evidence
    row['gap']=gap
    if status: row['status']=status
    row['build_environment']+='; new evidence: Windows24.21/PG16.4/PostGIS3.4 fake; SamsungSM-S928U1 Android17 native where explicitly labeled; Linux restore Node24.20/PG16.4 on this same PC'
replay=read('native/human-order-replay.json'); assert replay['status']=='PASS'
restore=read('restore/output/fixture-c052e6f3ac32.json'); assert restore['status']=='PASS'
assert restore['syntheticJobs']==[]
native_recovery=read('native/exact-two-recovered-audit.json'); assert native_recovery['status']=='PASS'
native_cancel=read('native/exact-two-free-cancel-audit.json'); assert native_cancel['status']=='PASS'
assert read('native/font-test-restored.json')['restored'] is True
same='[human report](HUMAN-RESULT.md); [same-order web EN](web-human-order/maker-completed-en-after-remount.jpg); [web AR viewport](web-human-order/maker-completed-ar-viewport.jpg); [ten signed event deliveries](native/human-order-replay.json)'
recovery='[native recovered receipt](native/exact-two-native-recovered-ar.png); [barrier/crash proof](native/exact-two-inflight-crash.json); [recovery audit](native/exact-two-recovered-audit.json); [free cancellation](native/exact-two-free-cancel-audit.json)'
refund='[native queued](native/refund-native-queued.png); [native automatic settlement](native/refund-native-settled.png); [native Arabic settlement](native/refund-native-settled-ar.png); [economic/stock audit](native/refund-retest-settled.json)'
pressure='[new pressure result](pressure/2026-12-11T08-27-03-056Z/RESULT.json); [pressure analysis](PRESSURE.md)'
drill='[actual standalone CLI artifact](restore/output/2026-12-11T09-18-29-014Z-restore-drill.json); [genuine-job fixture](restore/output/fixture-c052e6f3ac32.json); [runtime/source details](RESTORE.md)'
amend('M00','Founder reports Ahmed initiated the native purchase. The SAME order95099725… is completed on actual web EN/AR, with one2120 capture, one stock commitment and1680 earned. Ten signed fake event deliveries left all totals unchanged. Native completion recording/final screen follow-up was skipped at founder request.',same,'Qualified acceptance of the mobile-initiation/status link remains; recording/final native-screen follow-up was stopped. This is fake, not the actual Stripe founder demo.')
amend('A01','New exact-two-tray physical native force-close/lost-reply recovery returned the original UUID9b102c0a… and one orderbf97ec9c…, zero attempts. The original completed human order and settled-refund order remained unchanged. Existing browser race/repeat proof retained with source review.',recovery,'Auth-expiry pre/postcommit, API restart before child admission, simultaneous phone/web claims, pending-maker OPS/locks, 30-minute boundaries, delayed acknowledgement/cart edits and lookup-only outage client forks remain. Airplane mode was not executed.')
amend('A02','New native screen automatically converged queued→settled full2120 refund with no refresh/restart; new recovered native order canceled free with zero attempts/refunds. Existing dispatch-decision backend tests retained.',refund+'; '+recovery,'Dispatch-decision/restart/provider-cancel client forks and complete both-client convergence remain; the prior native polling defect itself is retested PASS.')
amend('A09','New strict3x100 actual independent buyer/card/session trials PASS, with90 queued pool clients,4 stock waiters and a directly observed blocker in each trial. One winner/capture and99 no-charge rejections each. All legacy business assertions retained.',pressure,'Current physical/native-web4:59/5:00 and30-minute reply boundary views remain. G01 strict pressure instrumentation is resolved by actual event-gated observations.')
amend('A10','Human order has exactly one dual-confirmation handoff, distinct maker/customer actors, one2120 capture and one1680 earned payable. Maker confirmed first, then customer; replay changed nothing.',same,'Remaining native code/lock/unlock/support-review/code-versus-confirmation race views and accepted independent TalkBack evidence. iPhone/VoiceOver deferred to Phase2. New stale web waiting notice requires triage (DEFECTS.md).')
amend('A11','Current shipped standalone Linux CLI PASS on genuine due payment.start/refund.send/provider_event.process, no synthetic probes, exact copied/source totals, two API polls/three worker polls, zero adapter/outbound attempts and clean stop. Existing lease/batch CI remains supporting evidence.',drill,'Current restored frontend readback/fake recovery and founder rehearsal still need accepted evidence. Windows import/child-stop limitations remain documented; same-PC Linux is not a second machine.')
amend('E01','Existing S1 economics retained. Current human order additionally has one2120 capture,320 commission/120 service fee,1680 earned payable, balanced journals and one stock commitment; ten signed event deliveries (one first ingestion and nine duplicate acknowledgements) changed no control totals.',same,'Bounded fake economics PASS; actual Stripe portal demonstration remains separate.','PASS')
amend('E02','Strict three independent100-buyer/card/session trials actually PASS with one last-tray winner and no negative stock; raw pressure/blocker samples and all300 references retained.',pressure,'Bounded automated concurrency condition; whole A09 still has physical timing-view gaps.','PASS')
amend('E07','The actual unmodified standalone CLI reproduced control totals and kept genuine due provider jobs unchanged under both normal fenced entrypoints, with zero adapter/outbound calls and clean stop.',drill,'Bounded automated restore proof only; founder rehearsal and frontend comparisons remain under A11.','PASS')
amend('P01.04','Actual source-pinned standalone restore artifact has pass:true, differences:[], syntheticJobs:[], no provider/outbound calls and cleanStop:true.',drill,'Supported Linux runtime on this PC; not a second-machine setup or a repaired Windows launcher.','PASS')
amend('E08','The SAME current order4fc5fb78… is observed canceled/refunded2120 in all four actual views: native Android EN/AR and Windows browser EN/AR. Order reference, amount and authoritative status agree.',refund+'; [four-view comparison](web-refund-order/cross-client-result.json); [web EN](web-refund-order/settled-en.jpg); [web AR](web-refund-order/settled-ar.jpg)','Bounded same-order EN/AR consistency PASS, independent acceptance pending. This is a refunded API-staged order, not the native-initiated Stripe founder demo.','PASS')
amend('E09','Native UI explicitly sent one new request against exact stock2, then a durable-postcommit reply barrier withheld201 while the app was force-stopped. Restart/sign-in/Basket recovered the original intent/order. Exactly one new order, one hold and zero attempts; native free cancellation restored2/0.',recovery,'Bounded lost-reply/force-close result; actual airplane-mode fork remains D12.','PASS')
api_resend='[exact-two same-intent API resend test](https://github.com/Sweets-Home/Sweets-Home/blob/'+SOURCE+'/apps/api/test/checkout.test.ts#L487); [current-main root test CI](https://github.com/Sweets-Home/Sweets-Home/actions/runs/48739575223)'
by_id['E09']['actual']+=' Separately, the current API test resends the identical intent after losing its reply against stock2 and asserts one order; the physical restart performed a lookup, not that API resend.'
by_id['E09']['evidence']+='; '+api_resend
by_id['E09']['gap']='Bounded exact-two API idempotent resend plus distinct native lost-reply/force-close recovery PASS. Mandatory airplane-mode interaction remains under D12/P02.03.'
by_id['E02']['evidence']+='; [historical losing-phone copy, section2](../day12-rehearsal-2026-12-02.md#2-live-two-client-rehearsal-real-api); [current Android rejection-copy test](https://github.com/Sweets-Home/Sweets-Home/blob/'+SOURCE+'/apps/mobile/__tests__/checkout.test.tsx#L191)'
by_id['E02']['actual']+=' Losing-phone copy is separately observed in the 2-Dec real-API rehearsal on ac3f46ad/ExpoGo58.0.5 Android17; current stock-pressure records are API rejection codes, while current Android tests retain the same rendered copy.'
by_id['P02.01']['actual']='Current-main CI48739575223 at7ff4c9bb completed successfully including the root npm test step. Earlier scoped runs retain their historical builds.'
by_id['P02.01']['evidence']='[current-main root test CI](https://github.com/Sweets-Home/Sweets-Home/actions/runs/48739575223); [source applicability](PROVENANCE.json)'
by_id['P02.01']['build_environment']+='; root-test CI48739575223 at exact current main7ff4c9bb, hosted Linux'
amend('P02.03',by_id['E09']['actual'],recovery+'; '+api_resend,'Contracts/API resend and new physical exact-two lost-reply/force-close branch are supported. Mandatory device row12 still lacks its exact-two airplane-mode disconnect/reconnect-and-resubmit fork; force-close is a distinct observation.','PARTIAL')
amend('D01','Current native persona/home/order screens show android-web-7ff4c9bb/sandbox pilot. Actual PC web EN completed-order page shows the same API build and pilot sandbox labeling. No old local banner substituted.','[native banner](native/refund-start-native.png); [web banner](web-human-order/maker-completed-en-after-remount.txt)','Bounded Samsung and PC web banner result.','PASS')
amend('D08','Actual Android font2.0 Arabic listing/basket reached. Maker-total21.20USD is clipped off the left edge; only trailing20 is visible. No request submitted at2.0; original1.0 restored and verified.','[P1 reproduction](DEFECTS.md); [actual clipped total](native/font2-basket-ar-top.png); [restored setting](native/font-test-restored.json)','F-M1-FONT2-TOTAL-01 must be fixed and physically retested. Remaining maximum-text actions were not passed; iOS Larger Text belongs to Phase2.','PARTIAL')
amend('D12','New exact stock2 native lost-reply/force-close/restart branch recovered one request and released its hold via native free cancellation. No radio/device network setting was changed.',recovery,'Actual airplane-mode/disconnection-and-resubmit fork remains unexecuted. Do not equate the controlled HTTP barrier with airplane mode.')
amend('D13','Founder reports Ahmed completed customer phone purchase/pickup with TalkBack ON, speech alone/no sighted help, no confusing labels/countdown interruptions, then OFF restored. Recording existence reported but filename not supplied. Founder then instructed skipping the recording/final-native-screen follow-up.','[attributed report and stop instruction](HUMAN-RESULT.md)','PARTIAL pending qualified acceptance of this human report; audio/video and final native completion screen were not reviewed. Do not rerun the skipped human case without a new request.','PARTIAL')
amend('D17','Historical normal native maker stock-choice/confirmation and web cancellation evidence retained after source comparison. Changed native read behavior is newly retested: queued→settled2120 automatically. Current same-order EN/AR native/web views show the full refund, and actual web maker statement shows a91 fee adjustment/order reversed.',refund+'; [actual maker statement](web-refund-order/maker-statement-en.txt); [new money references](native/additional-order-audit.json); [four-view result](web-refund-order/cross-client-result.json)','Proposed PASS combines unchanged historical UI-command evidence with the newly tested polling change and current refund/fee/client views. The new fixture was API-staged/canceled; no new full native command journey is claimed. Final reviewer must accept the source/evidence mapping.','PASS')
amend('D22','The actual corrected original-draft browser proof from PR152 uses exactly current main web/contracts/API blobs: both real engines return the original receipt/order, show the notice and issue zero extra POSTs. Prior exact-two simultaneous race/explicit-repeat results retained; the onClaim-only delta does not change dispatch/locking.', '[corrected real-browser proof](../m1-stale-notice-fix-2026-12-10/revision-2/browser-stale-original/2026-12-10T21-52-40-156Z/results.json); [source applicability](PROVENANCE.json)','Whole D22 proposed PASS from the combined bounded evidence; final independent reviewer must accept this mapping. No redundant browser rerun was performed.','PASS')
amend('D23','The installed native Hermes runtime actually reports crypto.randomUUID undefined immediately before submission. Its real native checkout committed UUID9b102c0a-423a-848c-8ca6-9467a16ae569, recovered the completed placement receipt after restart, and created one seller order. No feature injection or Expo Go substitute.', '[actual native feature probe](native/runtime-before-exact-two-submit.json); '+recovery,'Bounded Samsung installed-build missing-feature condition; final independent acceptance pending.','PASS')
for case,expected in {
 'P02.04':'Completed Phase1 Android device row set, including the second-tester TalkBack purchase. Founder explicitly deferred iPhone/VoiceOver row set to Phase2 (SCOPE.md).',
 'D03':'Declared allergens, possible cross-contact and none-declared read as separate items with TalkBack in Phase1; VoiceOver is deferred to Phase2.',
 'D08':'Android font scale2.0: no clipped buttons or essential monetary text; all actions reachable. iOS Larger Text/VoiceOver are deferred to Phase2.',
}.items():
    by_id[case]['original_expected']=by_id[case]['expected']; by_id[case]['expected']=expected
by_id['P02.04']['gap']='Complete the mandatory Android row set and qualified acceptance. iPhone/VoiceOver are Phase2 DEFERRED, not a Phase1 blocker and never PASS.'
by_id['D03']['actual']='Historical Android TalkBack review and the new attributed human report are retained; current complete separate allergen/cross-contact/none-declared spoken evidence was not independently reviewed. VoiceOver is deferred to Phase2.'
by_id['D03']['gap']='Android TalkBack separation of declared allergens, cross-contact and none-declared remains unaccepted. The founder stopped the human artifact follow-up; none is assigned. VoiceOver is Phase2 DEFERRED.'
by_id['P02.04']['actual']='Android row set remains partial, including the attributed human TalkBack report and unreviewed artifacts. iPhone/VoiceOver are Phase2 DEFERRED, not missing Phase1 device evidence.'
for row in rows:
    assert row['status'] in ['PASS','PARTIAL','BLOCKED']
    for target in re.findall(r'\]\(([^)]+)\)',row['evidence']):
        if not target.startswith(('https://','http://')) and target!='PROVENANCE.json': assert (HERE/target.split('#')[0]).exists(),target
counts=dict(collections.Counter(r['status'] for r in rows))
remaining=[r['id'] for r in rows if r['mandatory'] and r['status']!='PASS']
matrix={'source':SOURCE,'authorVerdict':'BLOCKED','notMilestoneComplete':True,'scope':'Phase1 Android + web; iPhone/VoiceOver Phase2 deferred',
 'meaning':'Observed/proposed bounded results, not author self-acceptance. Final separate qualified exact-head/current-base acceptance required.',
 'predecessor':str(OLD.relative_to(ROOT)/'ACCEPTANCE-MATRIX.json').replace('\\','/'),'counts':counts,'mandatoryRemaining':remaining,'rows':rows}
write('ACCEPTANCE-MATRIX.json',json.dumps(matrix,ensure_ascii=False,indent=2)+'\n')
escape=lambda s:str(s).replace('|','\\|').replace('\n',' ')
md=['# Phase1 Android/web acceptance matrix','',f'Assessed product source `{SOURCE}`. {len(rows)} requirements; '+', '.join(f'{v} {k}' for k,v in counts.items())+f'. {len(remaining)} mandatory requirements remain unaccepted. **Verdict BLOCKED; milestone not complete.**','',
 'PASS records an observed bounded result proposed for separate independent acceptance. Reused evidence keeps its actual original build/environment. [Source applicability](PROVENANCE.json) explains why it applies; no completed test was rerun merely to refresh a date. [Scope amendment](SCOPE.md) defers iPhone/VoiceOver to Phase2 without passing them. Every other mandatory criterion remains binding. [Actual cases](RESULTS.md), [defects](DEFECTS.md), [human instructions](HUMAN-STEPS.md).','',
 '| Requirement | Expected result | Actual observed result | Evidence path | Tested build/environment | PASS/PARTIAL/BLOCKED | Gap |','|---|---|---|---|---|---|---|']
for row in rows: md.append('| '+' | '.join(escape(row[k]) for k in ['id','expected','actual','evidence','build_environment','status','gap'])+' |')
write('ACCEPTANCE-MATRIX.md','\n'.join(md)+'\n')
verdict=['# Final verdict: BLOCKED','',f'Product source `{SOURCE}`. Phase1 Android + web is **not complete**. iPhone/VoiceOver are explicitly deferred to Phase2. New P1 F-M1-FONT2-TOTAL-01 blocks the required Android large-text journey. Separate qualified review of this evidence is still required.','',
 'The native refund fix, exact-two native recovery/missing-randomUUID, strict3x100 race and genuine-job standalone restore now have bounded executed evidence. Actual Stripe TEST portal/bank-success/founder demonstration, required resource/human decisions, remaining client forks and the Android defect are not replaced by green CI or by the completed standalone Stripe adapter contract. The founder stopped the TalkBack artifact follow-up; preserve the attributed report without inventing reviewed recording evidence.','',
 f'All {len(remaining)} remaining mandatory requirement rows (overlapping coverage requirements, not {len(remaining)} distinct defects):','']
for row in rows:
    if row['mandatory'] and row['status']!='PASS': verdict.append(f"- **{row['id']} — {row['status']}**: {row['expected']} Remaining: {row['gap']}")
verdict+=['','Optional/later rows remain explicitly recorded in the matrix. Phase2 iOS carry-forward is [PHASE2-IOS.md](PHASE2-IOS.md). No automatic live activation, new capacity, credentials, purchases or milestone completion is authorized by this report.']
write('FINAL-VERDICT.md','\n'.join(verdict)+'\n')
delta=lambda ref,paths:git('diff','--name-status',ref,SOURCE,'--',*paths).splitlines()
provenance={'source':SOURCE,'verifiedAt':datetime.datetime.now(datetime.timezone.utc).isoformat(),
 'workingHeadAtGeneration':git('rev-parse','HEAD'),'productWorkingDiff':git('diff','--name-only','HEAD','--','apps','packages'),
 'previousMatrixSource':previous['source'],'deltaFromPreviousAudit':delta(previous['source'],['apps','packages','package.json','package-lock.json','tsconfig.base.json']),
 'browserTestSource':'745a28d7ca5180c9ccec767d53a6437deb9b042d','browserApiWebContractsDelta':delta('745a28d7ca5180c9ccec767d53a6437deb9b042d',['apps/api','apps/web','packages','package.json','package-lock.json','tsconfig.base.json']),
 'reuseRationale':{'backend':'No apps/api change from previous11f46be5 audit. Prior19ee→55082→11f source comparison and original evidence stay linked in the predecessor provenance.',
 'webContracts':'Current API/web/contracts/root dependency blobs equal the corrected real-browser745a28d7/PR152 source. Earlier atomic race/repeat assertions remain relevant: the only contracts dispatch delta is optional call-local onClaim reporting; no request, durable shape, lock, claim or send behavior changed. Final reviewer must assess combined coverage.',
 'mobile':'Only OrderDetail refund polling and its tests changed from11f; changed native refund view was newly physically retested. Receipt, payment setup, catalog and two-maker UI retain their prior blobs. Shared callback has no wire/durable shape change. No global A01–A12 PASS inferred.'},
 'mainCI':{'id':48739575223,'status':'completed','conclusion':'success','head':SOURCE,'url':'https://github.com/Sweets-Home/Sweets-Home/actions/runs/48739575223'},
 'native':'Physical SamsungSM-S928U1 Android17, installed packagecom.anonymous.onlinecookportal0.0.0/code1, exact-source Metro8083, fakeAPI33741, ownedDBa29f943addfe; not browser emulation.',
 'restoration':'Font1.0 verified restored; TalkBackOFF/awake0 verified; bundle8081 and temporaryUSB mappings still require final connection cleanup.',
 'limits':'Earlier evidence is not relabeled new. Source-review/CI alone do not establish full coverage. Human/phone/browser/Linux/standalone TEST adapter scopes stay distinct.'}
assert provenance['productWorkingDiff']=='' and provenance['browserApiWebContractsDelta']==[]
write('PROVENANCE.json',json.dumps(provenance,indent=2)+'\n')
for row in rows:
    for target in re.findall(r'\]\(([^)]+)\)',row['evidence']):
        if not target.startswith(('https://','http://')): assert (HERE/target.split('#')[0]).exists(),target
print(json.dumps({'rows':len(rows),'counts':counts,'mandatoryRemaining':len(remaining),'verdict':'BLOCKED'}))
