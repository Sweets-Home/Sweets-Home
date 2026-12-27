import type { Tx } from '../../../db/pool';
import { recordAudit } from '../../../platform/audit';
import { appendOutbox } from '../../../platform/outbox';
import { err } from '../../../platform/errors';
import type { Owner } from './acceptance';

export const source='subscription.website';

export interface Bill extends Owner {
  invoiceId:string;
  agreementId:string;
  kind:'first'|'renewal';
  due:Date;
  deadline:Date|null;
  amountMinor:number;
  taxMinor:number;
}
export interface WebsiteReceipt {
  attemptId:string;
  invoiceId:string;
  status:'pending'|'settled'|'failed'|'review';
}

export async function invoice(tx:Tx,invoiceId:string):Promise<Bill> {
  const {rows:[bill]}=await tx.query<Bill>(`
    SELECT i.id AS "invoiceId",i.agreement_id AS "agreementId",i.maker_id AS "makerId",i.market_id AS "marketId",
      i.kind,i.currency,i.amount_minor AS "amountMinor",i.tax_minor AS "taxMinor",
      i.due_at AS due,i.deadline_at AS deadline,a.actor_id AS "actorId"
    FROM subscription_invoices i JOIN subscription_agreements a ON a.id=i.agreement_id
    WHERE i.id=$1 AND i.kind IN ('renewal','first') AND i.terms=a.terms`,[invoiceId]);
  if (!bill) throw err.notFound();
  return bill;
}

export async function reviewOpen(tx:Tx,bill:Pick<Bill,'makerId'>) {
  return !!(await tx.query(`
    SELECT FROM subscription_events e JOIN subscription_exceptions x ON x.event_id=e.id
    JOIN subscription_invoices i ON i.id=e.invoice_id
    WHERE i.maker_id=$1 AND e.source=$2 AND x.state<>'resolved'
      AND NOT EXISTS (SELECT FROM subscription_exceptions n WHERE n.event_id=x.event_id AND n.version>x.version)
    LIMIT 1`,[bill.makerId,source])).rowCount;
}

export async function event(tx:Tx,bill:Bill,attemptId:string,kind:string,payload:object,
  at:Date,occurred=at,exception?:{ reason:string; fingerprint:string }) {
  const {invoiceId,agreementId,marketId,actorId}=bill;
  const ref=[kind,attemptId,exception?.fingerprint].filter(Boolean).join(':');
  const data={attemptId,...payload,...exception};
  const {rows:[saved]}=await tx.query<{id:string}>(`
    INSERT INTO subscription_events(source,event_ref,agreement_id,invoice_id,actor_id,kind,payload,occurred_at,recorded_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT(source,event_ref) DO NOTHING RETURNING id`,
    [source,ref,agreementId,invoiceId,actorId,kind,data,occurred,at]);
  if (!saved) return;
  if (exception) {
    await tx.query(`INSERT INTO subscription_exceptions(event_id,actor_id,reason,state,recorded_at)
      VALUES ($1,$2,$3,'open',$4)`,[saved.id,actorId,exception.reason,at]);
  }
  const action=source+'.'+kind;
  const link={invoiceId,agreementId,eventId:saved.id};
  await recordAudit(tx,{actorId:kind==='claimed'?actorId:null,action,subjectType:'subscription_invoice',
    subjectId:invoiceId,marketId,after:{...link,...data},at});
  await appendOutbox(tx,{eventType:action,aggregateType:'subscription_event',aggregateId:saved.id,
    aggregateVersion:1,marketId,payload:link,occurredAt:at});
}
