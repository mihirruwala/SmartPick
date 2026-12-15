import { Router } from 'express';
import { Request, Response, NextFunction } from 'express';
import { pool, withTx } from '../db';
import { requireOperator } from '../middleware/auth';
import { collectSchema, parcelSchema, parcelSearchSchema, storeSchema, uuidSchema } from '../schemas';
import { resolveStudent } from '../students';

const router = Router();
const asyncRoute = (fn: (req:Request,res:Response)=>Promise<unknown>) => (req:Request,res:Response,next:NextFunction) => { void fn(req,res).catch(next); };
router.use(requireOperator);


// GET /api/parcels?q=&status=&page=&pageSize=
// Server-side search over tracking ID, registration number and student name, with status filter
// and offset pagination (pageSize <= 50). Operator-only, like every other parcel route.
router.get('/', asyncRoute(async (req, res) => {
  const input = parcelSearchSchema.safeParse(req.query);
  if (!input.success) return res.status(400).json({ error: input.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; ') });
  const { q, status, page, pageSize } = input.data;
  const where: string[] = []; const params: unknown[] = [];
  if (q) {
    params.push(`%${q.replace(/[\\%_]/g, m => '\\' + m)}%`);
    where.push(`(p.tracking_id ILIKE $${params.length} OR st.registration_no ILIKE $${params.length} OR st.student_name ILIKE $${params.length})`);
  }
  if (status) { params.push(status); where.push(`p.parcel_status = $${params.length}`); }
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = await pool.query(`SELECT COUNT(*)::int AS n FROM parcels p JOIN students st USING (student_id) ${clause}`, params);
  params.push(pageSize, (page - 1) * pageSize);
  const { rows } = await pool.query(
    `SELECT p.parcel_id, p.tracking_id, p.parcel_status, p.payment_type, p.payment_status, st.registration_no, st.student_name,
            s.slot_no, c.compartment_no, p.created_at, p.stored_at, p.collected_at
       FROM parcels p JOIN students st USING (student_id)
       LEFT JOIN compartments c ON c.compartment_id = p.compartment_id LEFT JOIN slots s ON s.slot_id = c.slot_id
       ${clause}
      ORDER BY p.created_at DESC, p.parcel_id
      LIMIT $${params.length - 1} OFFSET $${params.length}`, params);
  res.json({ items: rows, total: total.rows[0].n, page, pageSize });
}));

router.post('/', asyncRoute(async (req,res) => {
  const input=parcelSchema.safeParse(req.body); if(!input.success)return res.status(400).json({error:input.error.issues.map(i=>`${i.path.join('.')||'request'}: ${i.message}`).join('; ')});
  try {
    const result=await withTx(async c=>{
      // Reuse an existing student whose registration number differs only in letter case, so a
      // student is not split into two records (which would hide parcels from scanned lookups).
      const match=await resolveStudent(c,input.data.registrationNo);
      if(match.kind==='ambiguous')return {error:409,message:'More than one student matches that registration number when letter case is ignored. Enter it exactly as registered.'};
      const student=match.kind==='found'
        ? await c.query(`UPDATE students SET student_name=$2 WHERE student_id=$1 RETURNING student_id,registration_no`,[match.studentId,input.data.studentName])
        : await c.query(`INSERT INTO students(registration_no,student_name) VALUES($1,$2) ON CONFLICT(registration_no) DO UPDATE SET student_name=EXCLUDED.student_name RETURNING student_id,registration_no`,[input.data.registrationNo,input.data.studentName]);
      const parcel=await c.query(`INSERT INTO parcels(tracking_id,student_id,parcel_status,payment_type,payment_status) VALUES($1,$2,'REGISTERED',$3,$4) RETURNING parcel_id,tracking_id,parcel_status`,[input.data.trackingId,student.rows[0].student_id,input.data.paymentType,input.data.paymentStatus ?? (input.data.paymentType==='COD'?'PENDING':'PAID')]);
      return {...parcel.rows[0],registration_no:student.rows[0].registration_no};
    });
    if('error'in result)return res.status(result.error).json({error:result.message});
    res.status(201).json(result);
  } catch(error) { if((error as {code?:string;constraint?:string}).code==='23505')return res.status(409).json({error:'A parcel with this tracking ID is already registered'}); throw error; }
}));

router.post('/:parcelId/store', asyncRoute(async(req,res)=>{
  const id=uuidSchema.safeParse(req.params.parcelId), body=storeSchema.safeParse(req.body);
  if(!id.success||!body.success)return res.status(400).json({error:'Invalid parcel or compartment ID'});
  const out=await withTx(async c=>{
    const parcel=await c.query(`SELECT student_id,parcel_status FROM parcels WHERE parcel_id=$1 FOR UPDATE`,[id.data]);
    if(!parcel.rowCount)return {error:404,message:'Parcel not found'};
    if(parcel.rows[0].parcel_status!=='REGISTERED')return {error:409,message:'Parcel is not registered'};
    const comp=await c.query(`SELECT c.occupancy_status,s.slot_id,s.slot_status,s.slot_no,c.compartment_no FROM compartments c JOIN slots s USING(slot_id) WHERE c.compartment_id=$1 FOR UPDATE OF c`,[body.data.compartmentId]);
    if(!comp.rowCount)return {error:404,message:'Compartment not found'};
    if(comp.rows[0].occupancy_status!=='EMPTY'||comp.rows[0].slot_status!=='ACTIVE')return {error:409,message:'Compartment is not available'};
    await c.query(`UPDATE parcels SET compartment_id=$2,parcel_status='STORED',stored_at=NOW() WHERE parcel_id=$1`,[id.data,body.data.compartmentId]);
    await c.query(`UPDATE compartments SET occupancy_status='OCCUPIED' WHERE compartment_id=$1`,[body.data.compartmentId]);
    await c.query(`INSERT INTO activity_logs(parcel_id,student_id,slot_id,compartment_id,event_type,details) VALUES($1,$2,$3,$4,'PARCEL_STORED',$5)`,[id.data,parcel.rows[0].student_id,comp.rows[0].slot_id,body.data.compartmentId,{slotNo:comp.rows[0].slot_no,compartmentNo:comp.rows[0].compartment_no}]);
    return {status:'STORED'};
  });
  if('error'in out)return res.status(out.error ?? 500).json({error:out.message}); res.json(out);
}));

router.post('/:parcelId/retrieve',asyncRoute(async(req,res)=>{
  const id=uuidSchema.safeParse(req.params.parcelId); if(!id.success)return res.status(400).json({error:'Invalid parcel ID'});
  const out=await withTx(async c=>{
    const p=await c.query(`SELECT compartment_id,parcel_status FROM parcels WHERE parcel_id=$1 FOR UPDATE`,[id.data]);
    if(!p.rowCount)return {error:404,message:'Parcel not found'};
    if(p.rows[0].parcel_status!=='STORED')return {error:409,message:'Parcel is not stored'};
    const existing=await c.query(`SELECT command_id FROM hardware_commands WHERE parcel_id=$1 AND command_status IN ('PENDING','ACKNOWLEDGED') LIMIT 1`,[id.data]);
    if(existing.rowCount)return {commandId:existing.rows[0].command_id,status:'queued',existing:true};
    const device=await c.query(`SELECT device_id FROM hardware_devices ORDER BY created_at LIMIT 1`);
    if(!device.rowCount)return {error:503,message:'No device configured'};
    const command=await c.query(`INSERT INTO hardware_commands(device_id,parcel_id,compartment_id,command_type,command_status) VALUES($1,$2,$3,'LIGHT_COMPARTMENT','PENDING') RETURNING command_id`,[device.rows[0].device_id,id.data,p.rows[0].compartment_id]);
    return {commandId:command.rows[0].command_id,status:'queued',existing:false};
  });
  if('error'in out)return res.status(out.error ?? 500).json({error:out.message}); res.status(202).json(out);
}));

// POST /api/parcels/:parcelId/collect  {registrationNo, idChecked: true, paymentReceived?: true}
// Operator hand-over (for when the locker sensor is not used or not working). In one transaction it
// re-checks that the parcel is STORED and belongs to that student, records COD payment, marks the
// parcel COLLECTED, frees the compartment, closes outstanding light commands and writes the
// activity log. A repeated submission finds the parcel already COLLECTED and is rejected (409),
// so a pickup can never be recorded twice.
router.post('/:parcelId/collect', asyncRoute(async (req, res) => {
  const id = uuidSchema.safeParse(req.params.parcelId), body = collectSchema.safeParse(req.body);
  if (!id.success) return res.status(400).json({ error: 'Invalid parcel ID' });
  if (!body.success) return res.status(400).json({ error: body.error.issues[0]?.message ?? 'Invalid request' });
  const out = await withTx(async c => {
    const p = await c.query(
      `SELECT p.parcel_status, p.compartment_id, p.payment_type, p.payment_status, p.student_id, st.registration_no, c.slot_id, s.slot_no, c.compartment_no
         FROM parcels p JOIN students st USING (student_id)
         LEFT JOIN compartments c ON c.compartment_id = p.compartment_id LEFT JOIN slots s ON s.slot_id = c.slot_id
        WHERE p.parcel_id = $1 FOR UPDATE OF p`, [id.data]);
    if (!p.rowCount) return { error: 404, message: 'Parcel not found' };
    const row = p.rows[0];
    if (row.parcel_status === 'COLLECTED') return { error: 409, message: 'This parcel has already been collected' };
    if (row.parcel_status !== 'STORED' || !row.compartment_id) return { error: 409, message: 'Only parcels stored in a compartment can be handed over' };
    if (row.registration_no.toUpperCase() !== body.data.registrationNo.toUpperCase()) return { error: 409, message: 'This parcel belongs to a different student' };
    const codDue = row.payment_type === 'COD' && row.payment_status !== 'PAID';
    if (codDue && !body.data.paymentReceived) return { error: 409, message: 'Collect the cash-on-delivery payment before handing over this parcel' };
    await c.query('SELECT 1 FROM compartments WHERE compartment_id = $1 FOR UPDATE', [row.compartment_id]);
    await c.query(`UPDATE parcels SET parcel_status = 'COLLECTED', collected_at = NOW()${codDue ? ", payment_status = 'PAID'" : ''} WHERE parcel_id = $1`, [id.data]);
    await c.query(`UPDATE compartments SET occupancy_status = 'EMPTY' WHERE compartment_id = $1`, [row.compartment_id]);
    // A light command the locker has not picked up yet must not light an empty compartment. One the
    // ESP32 already acknowledged is left alone so its EXECUTED/FAILED report is still accepted.
    await c.query(`UPDATE hardware_commands SET command_status = 'FAILED', completed_at = NOW() WHERE parcel_id = $1 AND command_status = 'PENDING'`, [id.data]);
    await c.query(`INSERT INTO activity_logs (parcel_id, student_id, slot_id, compartment_id, event_type, details) VALUES ($1, $2, $3, $4, 'PARCEL_REMOVED', $5)`,
      [id.data, row.student_id, row.slot_id, row.compartment_id, { source: 'operator', slotNo: row.slot_no, compartmentNo: row.compartment_no, codPaymentRecorded: codDue }]);
    return { status: 'COLLECTED', slotNo: row.slot_no, compartmentNo: row.compartment_no, paymentRecorded: codDue };
  });
  if ('error' in out) return res.status(out.error ?? 500).json({ error: out.message });
  res.json(out);
}));

// GET /api/parcels/commands/:commandId — lets the desk show whether the locker actually ran a light command.
router.get('/commands/:commandId', asyncRoute(async (req, res) => {
  const id = uuidSchema.safeParse(req.params.commandId);
  if (!id.success) return res.status(400).json({ error: 'Invalid command ID' });
  const { rows } = await pool.query(
    `SELECT command_status, created_at, acknowledged_at, completed_at FROM hardware_commands WHERE command_id = $1`, [id.data]);
  if (!rows.length) return res.status(404).json({ error: 'Command not found' });
  res.json({ status: rows[0].command_status, createdAt: rows[0].created_at, acknowledgedAt: rows[0].acknowledged_at, completedAt: rows[0].completed_at });
}));

export default router;
