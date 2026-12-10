"""Build an append-only successor to the previously reviewed 71-row acceptance matrix."""
import json, pathlib, re, posixpath, subprocess
root = pathlib.Path(__file__).resolve().parent
old = root.parent.parent / 'milestone-1-2026-12-10'
source = '11f46be570f2fcf77d5401664f914b9b05f71faa'
current = subprocess.check_output(['git','rev-parse','HEAD'], text=True).strip()
subprocess.check_call(['git','diff','--exit-code',source,current,'--','apps','packages'], stdout=subprocess.DEVNULL)
matrix = json.loads((old/'ACCEPTANCE-MATRIX.json').read_text(encoding='utf-8'))
def relink(text):
    return re.sub(r'\]\(([^)]+)\)', lambda m: ']('+ (m[1] if '://' in m[1] else posixpath.normpath('../../milestone-1-2026-12-10/'+m[1])) +')', text)
for row in matrix['rows']:
    row['evidence'] = relink(row['evidence'])
    row['build_environment'] += '; reuse on55082e7d then11f46be5: unchanged app tree except standalone unimported contract CLI/test; see PROVENANCE.json'
by_id = {row['id']:row for row in matrix['rows']}
N='[native verification](native/VERIFICATION.json); [final readback](native/final-native-audit.json); [native report](RESULTS.md)'
B='[browser final run](browser-duplicates/2026-12-10T09-51-11-420Z/results.json)'
stale_paths=sorted((root/'browser-stale-original').glob('*/results.json'))
stale_path=stale_paths[-1] if stale_paths else None
stale=json.loads(stale_path.read_text(encoding='utf-8')) if stale_path else []
stale_pass=(len(stale)==2 and {x['name'] for x in stale}=={'chromium-with-locks','firefox-without-locks'}
            and all(x.get('source')==source and x.get('status')=='PASS' and x.get('afterLateB',{}).get('additionalCheckoutPosts')==0
                    and x.get('afterLateB',{}).get('previewCount')==2 for x in stale))
S='[original-reviewed stale-tab fork]('+stale_path.relative_to(root).as_posix()+')' if stale_path else '[stale-tab review finding](FOLLOWUP.md)'
def update(identifier, actual, gap, evidence=N, status='PARTIAL'):
    row=by_id[identifier]; row.update(actual=actual, gap=gap, status=status)
    row['evidence'] += '; '+evidence
    row['build_environment'] += '; new physical SamsungSM-S928U1 Android17 native JS/API55082e7d Node24.21 PG16/fake; Windows Chromium159/Firefox118 browser checks separately labeled'
update('M00','Current-main physical Samsung initiation, one2120 capture/one1680 pending payable, and native EN/AR receipts are now observed. Existing valid browser/API stock/replay evidence is reused. The exact phone-created order was not opened on web in this run.',
       'H01/H04 same-order native/web comparison and verified-handoff earned payable/provider replay remain; pending1680 then reversed payable is not an earned/replayed acceptance.')
update('E08','Current-main Samsung EN/AR receipts show the phone-created two-maker outcomes and charges. Existing current-app W6 compares a different web-created order in both locales. No same-order phone/web comparison is claimed.',
       'H03/H04 same actual current order on native and web in both locales remains.')
update('A01','Current-main native durable-postcommit withheld-response force-close/restart recovered the same intent and one Date order with zero payment attempts. Real Chromium159 and Firefox118(no Web Locks) exact-two-unit races, rebuilt-cart duplicate warning and explicit repeat pass. Earlier valid current-app CI/history reused.',
       'H01 remaining auth-expiry pre/postcommit, API restart before child admission, phone/web simultaneous claims, pending-maker OPS/locks, 30-minute boundaries, delayed acknowledgement/new cart edits, lookup outage and installed no-randomUUID image. Crash fixture Date stock5 does not close exact-two-unit D12.',N+'; '+B)
update('A02','Native free cancellation on the recovered Date order made zero attempts/refunds and released the hold. Native maker cancellation of the confirmed2120 order settled one full2120 refund and returned one tray. Pickup refund screen remained stale (F-M1-REFUND-01).',
       'F-M1-REFUND-01 plus H01/H05 dispatch-decision barriers, restart/provider-cancel forks and both-client convergence remain.',N+'; [defect](DEFECTS.md)')
update('A07','Physical current-main phone basket showed2120+1590=3710 before send, no holds; one phone submit created two orders. Maker A accepted on phone: one2120 capture/payable1680. Maker B declined on phone: zero attempts. Distinct maker headings/actions and captured2120 observed in EN/AR history and receipts.',
       'H02 changed price/allergen/cross-contact/pickup forks, original-card revisions and concurrent revision consent remain. Full target-device/AT set remains H03.')
update('A08','New founder-run real Stripe TEST adapter contract passed both cases at approved7731044, tree-identical to main55082e7d. New native economics use fake provider; they do not execute the real portal financial demonstration.',
       'H04: same actual portal phone order visible on web, verified pickup/earned1680, second maker refund, staff trail/reconciliation/dashboard and both-founder meeting record remain.',N+'; [founder contract](stripe-contract-founder.txt)')
update('E09','Controlled native crash after durable registration recovered one intent/order with no capture. Real browser exact-two-unit duplicate/repeat forks pass.',
       'H01 native lost-reply/airplane fork must use exact stock2; current Date crash fixture had stock5.',N+'; '+B)
update('E11',by_id['A07']['actual'],'H01/H04 current native/web different-card retry and successful same-charge bank proof remain; new native two-maker portion is executed.')
update('P01.07','Founder executed the separately reviewed and human-approved default-network integrated TEST adapter contract: chargeReplayRefund PASS, declinedCharge PASS, exit0. One2120 capture/replay/full refund, actual fee91/net2029, separate500 decline captured0. Exact source7731044 has identical full tree to current main55082e7d.',
       'No execution gap for this bounded contract. Independent artifact acceptance recorded in retrospective review6277926667 at identical integrated tree; the new follow-up still needs its own exact-head/current-base review. This does not pass Task16a again or H04.',
       '[canonical contract artifact](../../../../../evidence/runs/2026-12-10T09-58-45Z-stripe-contract.txt); [founder transcript](stripe-contract-founder.txt); [approved harness](../contract/README.md)', 'PASS')
update('P02.03',by_id['E09']['actual'],by_id['E09']['gap'],N+'; '+B)
update('D01','Current-main Samsung native sign-in and completion-55082e7d banner observed; unchanged current-app Windows browser banner evidence reused.',
       'H03 applicable iPhone/other target-device row sets remain unavailable; do not treat Samsung as every target.')
update('D05',by_id['A07']['actual'],
       'No execution gap for the specified Samsung two-maker row; independently accepted in review6277926667. Other A07 forks/target devices remain separate.',N,'PASS')
update('D12',by_id['E09']['actual'],by_id['E09']['gap'],N+'; '+B)
update('D17','Current-main maker phone cancellation required stock choice and confirmation; one2120 refund settled, stock restored once, payable reversed and actual fake processor cost91 retained. Native screen kept Cancellation requested/Refund queued after settlement until reopened.',
       'F-M1-REFUND-01 must be fixed/retested. Real Stripe portal cancellation and full target-device row sets remain H04/H03.',N+'; [defect](DEFECTS.md)')
update('D22','Two tabs in fresh contexts each obtained distinct previews with identical digests and same synthetic card. Exact stock2. Chromium159 with Web Locks and real Firefox118 preference-disabled Web Locks each: two UI Place invocations, one original order/hold, stale-tab duplicate warning, and a second order only after explicit Send a new request with repeatOf lineage.',
       'No execution gap for this bounded Windows browser row; independent acceptance pending. Phone/web simultaneous and other A01 forks remain separate.',B,'PASS')
if stale_pass:
    by_id['D22']['actual'] += ' Separate exact fork on main11f46be5: after only A completed, B retained its original reviewed draft/offer, resumed it without a new preview or cart rebuild, showed the earlier-result notice and original receipt, and issued zero additional checkout POSTs in each engine.'
    by_id['D22']['evidence'] += '; '+S
    by_id['D22']['build_environment'] += '; original-draft follow-up source11f46be5, fresh owned PG16/fake browser fixtures'
else:
    by_id['D22']['status']='PARTIAL'
    by_id['D22']['actual']='Both engines prove the simultaneous race and explicit repeat. The earlier warning rebuilt the basket. The separate original-draft run records its actual identity/POST outcome; its explicit earlier-request notice assertion did not pass. See the exact run and follow-up without substituting rebuilt-cart coverage.'
    by_id['D22']['gap']='Independent finding6277926667: retain PARTIAL pending exact original-draft result/zero-POST evidence and disposition of the unobserved already-sent notice. Failed check remains visible; no oversell failure inferred.'
    by_id['D22']['evidence'] += '; '+S
update('D25','Real Firefox118 fresh profile records secureContext=true and Web Locks absent without injected API overrides; duplicate race/rebuilt-cart warning/explicit-repeat passes with exact stock2. Shared basket was added in one tab and observed by both.',
       'H01/H02: add-from-both-tabs fork and remove-maker while duplicate/outage prompt is visible still need exact execution; current native prompt invalidation/fresh consent remains.',B)
for identifier in ['A04','P02.05','D14','D15']:
    by_id[identifier]['gap'] += ' Founder contract is a standalone adapter run; it does not execute native/web PaymentSheet, bank-success or replacement-card UI on current main.'
matrix.update(source=source, predecessor='../../milestone-1-2026-12-10/ACCEPTANCE-MATRIX.json', authorVerdict='BLOCKED', notMilestoneComplete=True,
              meaning='PASS is a bounded executed result proposed for separate qualified review, never author self-acceptance. Existing accepted evidence retains its original build. Whole A01-A12 remain PARTIAL. See final exact-head/current-base PR review.')
(root/'ACCEPTANCE-MATRIX.json').write_text(json.dumps(matrix, ensure_ascii=False, indent=2)+'\n', encoding='utf-8')
counts={status:sum(row['status']==status for row in matrix['rows']) for status in ['PASS','PARTIAL','BLOCKED']}
remaining=[row for row in matrix['rows'] if row['mandatory'] and row['status']!='PASS']
header=f'''# Acceptance matrix · current-main completion follow-up

Source: `{source}`. {len(matrix['rows'])} requirements; {counts['PASS']} bounded PASS, {counts['PARTIAL']} PARTIAL, {counts['BLOCKED']} BLOCKED. **{len(remaining)} mandatory requirements remain unaccepted.** All whole A01–A12 remain PARTIAL. Final verdict: **BLOCKED**.

This successor preserves the previously reviewed matrix and evidence unchanged. PASS denotes an executed bounded result proposed for independent acceptance; the author does not accept their own evidence. New phone evidence is native ADB/Android UI. Browser evidence is explicitly Windows browser. Existing valid tests were reused after source comparison, not relabeled as new execution. See [provenance](PROVENANCE.json), [case results](RESULTS.md), [human steps](HUMAN-STEPS.md) and the final exact-head/current-base independent PR review.

| Requirement | Expected result | Actual observed result | Evidence | Tested build/environment | Status | Gap |
|---|---|---|---|---|---|---|
'''
def cell(text): return str(text).replace('|','\\|').replace('\n',' ')
lines=['| '+' | '.join(cell(row[key]) for key in ['id','expected','actual','evidence','build_environment','status','gap'])+' |' for row in matrix['rows']]
(root/'ACCEPTANCE-MATRIX.md').write_text(header+'\n'.join(lines)+'\n', encoding='utf-8')
verdict=f'''# FINAL VERDICT: BLOCKED

The first engineering milestone for Plans01/02 is **not complete**. Source `{source}`. {counts['PASS']} bounded PASS, {counts['PARTIAL']} PARTIAL, {counts['BLOCKED']} BLOCKED; **{len(remaining)} mandatory requirements remain unaccepted**. All A01–A12 remain PARTIAL. This is the evidence author's proposed disposition; separate qualified exact-head/current-base review is required.

The Samsung two-maker row and founder-account integrated TEST adapter contract have independent bounded acceptance. Genuine no-Web-Locks/exact-two-unit races and explicit repeats pass, while D22 retains the exact original-stale-draft coverage/notice limit documented in FOLLOWUP.md. Controlled native in-flight recovery, free cancel, maker decline, refund economics, account isolation and EN/AR receipts have bounded results. A native pickup refund screen convergence defect remains FAIL. No iPhone, VoiceOver, new TalkBack or second-machine attestation is invented.

Details: [matrix](ACCEPTANCE-MATRIX.md), [results](RESULTS.md), [defect](DEFECTS.md), [precise human steps](HUMAN-STEPS.md). Existing orders/stock/private configuration and all seven prior holds are preserved; destructive fixtures use marker-owned fake databases. The real Stripe run was performed privately by the founder using the approved harness.

## Every remaining mandatory requirement

'''
verdict+='\n\n'.join(f"- **{row['id']} — {row['status']}**: {row['expected']} **Remaining:** {row['gap']}" for row in remaining)+'\n'
(root/'FINAL-VERDICT.md').write_text(verdict, encoding='utf-8')
print(json.dumps({'rows':len(matrix['rows']), 'counts':counts, 'mandatoryUnaccepted':len(remaining), 'verdict':'BLOCKED'}))
