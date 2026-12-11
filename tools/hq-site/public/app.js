import { trustedReport, parseConfig, configBody, replaceDescription, labelChanges, safeColor, safePriority, fill } from './hq-lib.js';
// Sweets@Home HQ page. Data lives in GitHub (issues, comments, the pinned hq:config issue),
// read and written through this site's Worker at /api and /auth.
new MutationObserver(()=>{for(const c of document.querySelectorAll('.stack td:not([data-l])')){let i=0,p=c;while(p=p.previousElementSibling)i+=p.colSpan;c.dataset.l=c.closest('table').rows[0].cells[i]?.textContent||''}}).observe(document,{childList:true,subtree:true});
{
const $=s=>document.querySelector(s);
const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
let lang='ar';
try{lang=localStorage.getItem('hq-lang')||'ar'}catch(e){}
const I18N={
en:{hq:'Virtual HQ',nav_office:'Office',nav_tasks:'Tasks',nav_sessions:'Sessions',nav_learning:'Learning & research',nav_connect:'Connect',nav_3d:'Walk the 3D office',
office_title:'Sweets＠Home HQ',office_sub:'Who is on the team, where they sit and what they are working on. People with no open task wait in the break room.',
new_emp:'+ New employee',st_sessions:'Active sessions reported',st_agents:'AI employees',st_founders:'Founders',st_open:'Open tasks',st_saved:'Changes',
all:'All',in_view:'{n} people in view',
sv_ok:'All changes saved',sv_saving:'Saving…',sv_err:'Not saved',sv_load:'Loading HQ data…',sv_slow:'Can’t reach the HQ database yet',sv_off:'Signed out',
tab_work:'Role and work',tab_model:'Model and session',f_desc:'Description',f_persona:'Persona and boundaries',f_current:'Current work',none_open:'No open task. Waiting in the break room.',
assign:'Assign task',copy_brief:'Copy assignment brief',copied:'Brief copied',edit_role:'Edit role and persona',
f_agent:'Subagent file',f_model:'Model',f_session:'Linked Claude session',no_session:'Not linked to a session',last_report:'Last report',no_report:'No report yet',founder_note:'Founder. Approves money, permissions and destructive changes; not an AI agent.',
tasks_title:'Tasks',tasks_sub:'The planning board. Moving a card plans work; it does not start or stop a session.',
c_waiting:'Waiting',c_ready:'Ready',c_progress:'In progress',c_review:'In review',c_merged:'Merged',c_verified:'Verified',add_task:'Add task',unassigned:'Unassigned',no_cards:'Nothing here',
sess_title:'Sessions',sess_sub:'HQ REPORT and automatic-start comments that Claude and Codex runs post on GitHub tasks, newest first.',log_report:'Log a report',
roles_ne:'Roles ≠ running sessions',roles_ne_p:'The office and task board are for planning. A row here appears only when a real Claude Code session reports what it did. Nothing on this page starts, stops or controls a session.',
th_agent:'Agent',th_status:'Status',th_session:'Session',th_time:'Last report',th_summary:'Summary and outputs',th_evidence:'Evidence',no_reports:'No session has reported yet. A session writes here when it finishes (see docs/hq/virtual-hq.md).',
s_running:'Running',s_done:'Done',s_blocked:'Blocked',s_failed:'Failed',
learn_title:'Learning and research',learn_sub:'Findings the research lead proposes. Accept one and turn it into a task when it should change how the team works.',add_finding:'Add finding',
s_proposed:'Proposed',s_accepted:'Accepted',s_rejected:'Rejected',accept:'Accept',reject:'Reject',to_task:'Make a task',no_findings:'No findings yet. Ask Sami to research a question.',
conn_title:'Connect',conn_sub:'What the HQ is wired to. Each card says how to connect it.',k_people:'People and roles',k_reports:'Claude Code session reports',k_runner:'Always-on runner',k_git:'Git, reviews and tests',
on:'Connected',off:'Not connected',ready:'Ready',mark_on:'Mark connected',mark_off:'Mark not connected',
d_people:'{n} roles in the office, each backed by a subagent in .claude/agents/.',d_reports_on:'{n} reports received. Latest {t}.',d_reports_off:'No session has written a report yet. Ask any session to follow docs/hq/virtual-hq.md.',
d_runner:'Wake Atlas on a timer with a Claude desktop scheduled task or a cloud scheduled task (/schedule). Each run reads the board, assigns the next ready task and reports here.',
d_git:'Repository Sweets-Home/Sweets-Home. Sessions use the gh CLI for branches, PRs and CI; install the Claude GitHub app for PR reviews. Sign in with gh auth login on this PC.',
name:'Name',role_en:'Role (English)',role_ar:'Role (Arabic)',dept:'Department',kind:'Kind',k_agent:'AI agent',k_founder:'Founder',desc_en:'Description (English)',desc_ar:'Description (Arabic)',
code:'ID',title:'Title',desc:'Description',status:'Column',assignee:'Assignee',priority:'Priority',save:'Save',cancel:'Cancel',del:'Delete',close:'Close',
r_agent:'Agent',r_ticket:'Task',r_session:'Session or run ID',r_summary:'Summary',r_outputs:'Outputs (branch, PR, files)',r_evidence:'Evidence (tests, checks)',r_when:'When',
fi_title:'Finding',fi_body:'What we learned and what to change',fi_by:'Proposed by',fi_source:'Source',new_task_opt:'+ New task…',pick_task:'Task',new_title:'New task title',
edit_task:'Edit task',new_task:'New task',new_member:'New employee',edit_member:'Edit role and persona',new_report:'Log a session report',new_finding:'New finding',
saved_toast:'Saved',deleted_toast:'Deleted',err_toast:'Could not save: ',copy_manual:'Copy this brief',confirm_del:'Delete for good?',yes_del:'Yes, delete',
runner:'Run with',r_claude:'Claude',r_codex:'Codex',not_on_gh:'Not on GitHub yet',k_codex:'Codex (partner)',d_codex:'Your partner runs Codex agents on the same GitHub tasks. Codex reads AGENTS.md and docs/hq/shared-tasks.md, claims a task, works as its role and reports on the issue.',
d_git2:'Shared task list: GitHub Issues labelled hq:task in Sweets-Home/Sweets-Home. Last sync {t}. Ask Claude to “sync the HQ” to refresh.',never:'never',
new_dept:'+ Department',edit_dept:'Edit department',dept_en:'Name (English)',dept_ar:'Name (Arabic)',color:'Room colour',d_skills:'Skills (one per line: a .claude/skills name)',d_resources:'Resources (one per line: title | link or repo path)',
dept_note:'Every agent in this department also gets these skills and resources. Saved straight to the pinned HQ team config issue on GitHub, which Claude and Codex runs read.',dept_busy:'Move this department’s people elsewhere first.',
f_kit:'Skills and resources',k_skills:'Skills',k_res:'Resources',from_dept:'from {d}',no_kit:'None yet. Add them in Edit role and persona, or on the department.',
after:'Starts after (task numbers)',after_hint:'Example: #119, #120. The task waits until those are closed, then becomes Ready and starts by itself if it has Claude or Codex as runner. It is saved to GitHub at once; each automatic run uses the runner’s plan.',after_card:'Starts after {x}',
signin_title:'Sign in to the HQ',signin_p:'Use the GitHub account that has write access to Sweets-Home/Sweets-Home. Everything you change here is saved on GitHub as you.',signin_btn:'Sign in with GitHub',signout:'Sign out',cfg_bad:'The HQ team config on GitHub is unreadable, so people and departments can’t be saved. Fix the JSON in the hq:config issue first.',by_user:'posted by {u}',waits_on:'Saved as Waiting: it starts when {x} close.',signed_out:'You are signed out.',
auto_started:'Started automatically on GitHub.',no_config:'The HQ team config issue (label hq:config) is missing.',
k_tasks:'Shared task list (GitHub)',d_tasks:'{n} tasks from GitHub Issues labelled hq:task. Refreshed {t}; changes you make here are saved to GitHub at once.',
k_auto:'Automatic starts and chains',d_auto_on:'hq-auto.yml is active: a Ready task with Claude or Codex as runner starts by itself, and chain steps start when the tasks before them close.',d_auto_off:'Not active yet: hq-auto.yml starts working once PR #145 is merged into main.',
k_claude:'Claude on GitHub (@claude)',d_claude_on:'claude.yml is active: writing @claude on a task starts a Claude run on your plan.',d_claude_off:'Not active yet: claude.yml starts working once PR #145 is merged into main.'},
ar:{hq:'المقر الافتراضي',nav_office:'المكتب',nav_tasks:'المهام',nav_sessions:'الجلسات',nav_learning:'التعلّم والبحث',nav_connect:'الربط',nav_3d:'تجوّل في المكتب ثلاثي الأبعاد',
office_title:'مقر Sweets＠Home',office_sub:'من في الفريق، وأين يجلس، وعلى ماذا يعمل. من ليست لديه مهمة مفتوحة ينتظر في غرفة الاستراحة.',
new_emp:'+ موظف جديد',st_sessions:'جلسات نشطة مُبلَّغ عنها',st_agents:'موظفو الذكاء الاصطناعي',st_founders:'المؤسسون',st_open:'مهام مفتوحة',st_saved:'التغييرات',
all:'الكل',in_view:'{n} في العرض',
sv_ok:'تم حفظ كل التغييرات',sv_saving:'جارٍ الحفظ…',sv_err:'لم يُحفظ',sv_load:'جارٍ تحميل بيانات المقر…',sv_slow:'تعذّر الوصول إلى قاعدة بيانات المقر حتى الآن',sv_off:'غير مسجّل الدخول',
tab_work:'الدور والعمل',tab_model:'النموذج والجلسة',f_desc:'الوصف',f_persona:'الشخصية والحدود',f_current:'العمل الحالي',none_open:'لا توجد مهمة مفتوحة. ينتظر في غرفة الاستراحة.',
assign:'إسناد مهمة',copy_brief:'نسخ ملخّص التكليف',copied:'تم نسخ الملخّص',edit_role:'تعديل الدور والشخصية',
f_agent:'ملف الوكيل الفرعي',f_model:'النموذج',f_session:'جلسة Claude المرتبطة',no_session:'غير مرتبط بجلسة',last_report:'آخر تقرير',no_report:'لا يوجد تقرير بعد',founder_note:'مؤسس. يعتمد المال والصلاحيات والتغييرات الهدّامة؛ ليس وكيل ذكاء اصطناعي.',
tasks_title:'المهام',tasks_sub:'لوحة التخطيط. نقل البطاقة يخطّط العمل فقط، ولا يبدأ جلسة ولا يوقفها.',
c_waiting:'بانتظار',c_ready:'جاهزة',c_progress:'قيد التنفيذ',c_review:'قيد المراجعة',c_merged:'مدموجة',c_verified:'مُتحقَّق منها',add_task:'إضافة مهمة',unassigned:'غير مُسندة',no_cards:'لا شيء هنا',
sess_title:'الجلسات',sess_sub:'تعليقات HQ REPORT والبدء التلقائي التي تكتبها تشغيلات Claude وCodex على مهام GitHub، الأحدث أولًا.',log_report:'تسجيل تقرير',
roles_ne:'الأدوار ≠ الجلسات العاملة',roles_ne_p:'المكتب ولوحة المهام للتخطيط فقط. لا يظهر صف هنا إلا عندما تُبلِغ جلسة Claude Code حقيقية بما أنجزته. لا شيء في هذه الصفحة يبدأ جلسة أو يوقفها أو يتحكّم بها.',
th_agent:'الوكيل',th_status:'الحالة',th_session:'الجلسة',th_time:'آخر تقرير',th_summary:'الملخّص والمخرجات',th_evidence:'الأدلة',no_reports:'لم تُبلِغ أي جلسة بعد. تكتب الجلسة هنا عند انتهائها (راجع docs/hq/virtual-hq.md).',
s_running:'تعمل',s_done:'منتهية',s_blocked:'متوقّفة',s_failed:'فشلت',
learn_title:'التعلّم والبحث',learn_sub:'نتائج يقترحها مسؤول البحث. اقبل النتيجة وحوّلها إلى مهمة إذا كان يجب أن تغيّر طريقة عمل الفريق.',add_finding:'إضافة نتيجة',
s_proposed:'مقترحة',s_accepted:'مقبولة',s_rejected:'مرفوضة',accept:'قبول',reject:'رفض',to_task:'تحويل إلى مهمة',no_findings:'لا توجد نتائج بعد. اطلب من سامي بحث سؤال.',
conn_title:'الربط',conn_sub:'بماذا يتصل المقر. كل بطاقة تشرح طريقة الربط.',k_people:'الأشخاص والأدوار',k_reports:'تقارير جلسات Claude Code',k_runner:'مشغّل دائم',k_git:'Git والمراجعات والاختبارات',
on:'متصل',off:'غير متصل',ready:'جاهز',mark_on:'تعيين كمتصل',mark_off:'تعيين كغير متصل',
d_people:'{n} دورًا في المكتب، لكل منها وكيل فرعي في ‎.claude/agents/‎.',d_reports_on:'وصل {n} تقرير. الأحدث {t}.',d_reports_off:'لم تكتب أي جلسة تقريرًا بعد. اطلب من أي جلسة اتباع docs/hq/virtual-hq.md.',
d_runner:'أيقظ أطلس على جدول زمني بمهمة مجدولة في تطبيق Claude أو مهمة سحابية مجدولة (‎/schedule‎). كل تشغيل يقرأ اللوحة ويُسند المهمة الجاهزة التالية ويُبلِغ هنا.',
d_git:'المستودع Sweets-Home/Sweets-Home. تستخدم الجلسات أداة gh للفروع وطلبات الدمج والتكامل المستمر؛ ثبّت تطبيق Claude على GitHub لمراجعة طلبات الدمج. سجّل الدخول بالأمر gh auth login على هذا الجهاز.',
name:'الاسم',role_en:'الدور (بالإنجليزية)',role_ar:'الدور (بالعربية)',dept:'القسم',kind:'النوع',k_agent:'وكيل ذكاء اصطناعي',k_founder:'مؤسس',desc_en:'الوصف (بالإنجليزية)',desc_ar:'الوصف (بالعربية)',
code:'المعرّف',title:'العنوان',desc:'الوصف',status:'العمود',assignee:'المُسند إليه',priority:'الأولوية',save:'حفظ',cancel:'إلغاء',del:'حذف',close:'إغلاق',
r_agent:'الوكيل',r_ticket:'المهمة',r_session:'معرّف الجلسة أو التشغيل',r_summary:'الملخّص',r_outputs:'المخرجات (فرع، طلب دمج، ملفات)',r_evidence:'الأدلة (اختبارات، فحوص)',r_when:'الوقت',
fi_title:'النتيجة',fi_body:'ما تعلّمناه وما يجب تغييره',fi_by:'اقترحها',fi_source:'المصدر',new_task_opt:'+ مهمة جديدة…',pick_task:'المهمة',new_title:'عنوان المهمة الجديدة',
edit_task:'تعديل المهمة',new_task:'مهمة جديدة',new_member:'موظف جديد',edit_member:'تعديل الدور والشخصية',new_report:'تسجيل تقرير جلسة',new_finding:'نتيجة جديدة',
saved_toast:'تم الحفظ',deleted_toast:'تم الحذف',err_toast:'تعذّر الحفظ: ',copy_manual:'انسخ هذا الملخّص',confirm_del:'حذف نهائيًا؟',yes_del:'نعم، احذف',
runner:'التشغيل عبر',r_claude:'Claude',r_codex:'Codex',not_on_gh:'ليست على GitHub بعد',k_codex:'Codex (الشريك)',d_codex:'يشغّل شريكك وكلاء Codex على مهام GitHub نفسها. يقرأ Codex ملفي AGENTS.md وdocs/hq/shared-tasks.md، ويحجز المهمة، ويعمل بدورها، ويكتب تقريره على المهمة.',
d_git2:'قائمة المهام المشتركة: مهام GitHub ذات الوسم hq:task في Sweets-Home/Sweets-Home. آخر مزامنة {t}. اطلب من Claude «مزامنة المقر» للتحديث.',never:'لم تتم بعد',
new_dept:'+ قسم',edit_dept:'تعديل القسم',dept_en:'الاسم (بالإنجليزية)',dept_ar:'الاسم (بالعربية)',color:'لون الغرفة',d_skills:'المهارات (واحدة في كل سطر: اسم مهارة من ‎.claude/skills‎)',d_resources:'الموارد (واحد في كل سطر: العنوان | رابط أو مسار في المستودع)',
dept_note:'كل وكيل في هذا القسم يحصل أيضًا على هذه المهارات والموارد. تُحفظ مباشرة في مهمة إعدادات الفريق المثبّتة على GitHub، التي تقرؤها تشغيلات Claude وCodex.',dept_busy:'انقل موظفي هذا القسم إلى قسم آخر أولًا.',
f_kit:'المهارات والموارد',k_skills:'المهارات',k_res:'الموارد',from_dept:'من {d}',no_kit:'لا شيء بعد. أضفها من تعديل الدور والشخصية أو من القسم.',
after:'تبدأ بعد (أرقام المهام)',after_hint:'مثال: ‎#119, #120‎. تنتظر المهمة حتى تُغلق تلك المهام، ثم تصبح جاهزة وتبدأ تلقائيًا إذا كان مشغّلها Claude أو Codex. تُحفظ على GitHub فورًا، وكل تشغيل تلقائي يستهلك من خطة المشغّل.',after_card:'تبدأ بعد {x}',
signin_title:'تسجيل الدخول إلى المقر',signin_p:'استخدم حساب GitHub الذي يملك صلاحية الكتابة على Sweets-Home/Sweets-Home. كل ما تغيّره هنا يُحفظ على GitHub باسمك.',signin_btn:'الدخول عبر GitHub',signout:'تسجيل الخروج',cfg_bad:'إعدادات الفريق على GitHub غير مقروءة، لذا لا يمكن حفظ الأشخاص والأقسام. أصلح JSON في مهمة hq:config أولًا.',by_user:'نشره {u}',waits_on:'حُفظت كمنتظرة: تبدأ عند إغلاق {x}.',signed_out:'تم تسجيل خروجك.',
auto_started:'بدأت تلقائيًا على GitHub.',no_config:'مهمة إعدادات الفريق (الوسم hq:config) غير موجودة.',
k_tasks:'قائمة المهام المشتركة (GitHub)',d_tasks:'{n} مهمة من مهام GitHub ذات الوسم hq:task. آخر تحديث {t}؛ ما تغيّره هنا يُحفظ على GitHub فورًا.',
k_auto:'البدء التلقائي والسلاسل',d_auto_on:'hq-auto.yml يعمل: المهمة الجاهزة التي مشغّلها Claude أو Codex تبدأ وحدها، وخطوات السلسلة تبدأ عند إغلاق ما قبلها.',d_auto_off:'لم يعمل بعد: يبدأ hq-auto.yml بالعمل بعد دمج طلب الدمج #145 في main.',
k_claude:'Claude على GitHub (‎@claude‎)',d_claude_on:'claude.yml يعمل: كتابة ‎@claude‎ على مهمة تبدأ تشغيل Claude على خطتك.',d_claude_off:'لم يعمل بعد: يبدأ claude.yml بالعمل بعد دمج طلب الدمج #145 في main.'}};
const t=(k,v)=>{const s=(I18N[lang]&&I18N[lang][k])??I18N.en[k]??k;return v?fill(s,v):s};
const DEF_DEPTS=[
{id:'eng',en:'Engineering',ar:'الهندسة',c:'#4a5fd0',x:0,y:0,w:7,h:4,order:1},
{id:'pd',en:'Product & Design',ar:'المنتج والتصميم',c:'#c2185b',x:0,y:5,w:4,h:4,order:3},
{id:'mo',en:'Marketing & Ops',ar:'التسويق والعمليات',c:'#c9821a',x:5,y:5,w:3,h:4,order:4},
{id:'rl',en:'Research & Learning',ar:'البحث والتعلّم',c:'#14806f',x:9,y:5,w:3,h:4,order:5},
{id:'sc',en:'Security & Compliance',ar:'الأمن والامتثال',c:'#7a4b9e',x:8,y:0,w:4,h:4,order:2},
{id:'fd',en:'Founders',ar:'المؤسسون',c:'#7b4e33',x:0,y:10,w:5,h:3,order:90},
{id:'br',en:'Break room',ar:'غرفة الاستراحة',c:'#8a8f86',x:6,y:10,w:6,h:4,order:91}];
let DEPTS=DEF_DEPTS.slice();
const dept=id=>DEPTS.find(d=>d.id===id)||DEPTS[0];
const dn=d=>lang==='ar'?(d.ar||d.en||d.id):(d.en||d.id);
const lines=v=>Array.isArray(v)?v.map(String).filter(Boolean):String(v||'').split('\n').map(s=>s.trim()).filter(Boolean);
const workDepts=()=>DEPTS.filter(d=>d.id!=='br'&&d.id!=='fd');
const COLS=['waiting','ready','progress','review','merged','verified'];
const OPEN=['ready','progress','review'];
function rooms(){const R={},todo=[];for(const d of [...DEPTS].sort((a,b)=>(a.order??50)-(b.order??50))){if([d.x,d.y,d.w,d.h].every(v=>Number.isFinite(+v)&&v!==''&&v!=null))R[d.id]={x:+d.x,y:+d.y,w:Math.max(3,+d.w),h:Math.max(3,+d.h)};else todo.push(d)}
 let bottom=Object.values(R).reduce((m,r)=>Math.max(m,r.y+r.h),0)+1,cx=0;
 for(const d of todo){const w=4;if(cx+w>12){cx=0;bottom+=5}R[d.id]={x:cx,y:bottom,w,h:4};cx+=w+1}return R}
const SKIN=['#f1c7a5','#d9a27c','#b97c56','#8d5a3b','#e8b896','#6f452c'];
const HAIR=['#2b1d16','#4a2f1f','#7a4a28','#1b1b1b','#a8662f','#5b3a29','#c9b9a8'];
const S={members:[],tasks:[],reports:[],findings:[],meta:{}};
let db=null,status='load',filter='all',sel=null,tab='work',dragId=null;
const got={members:false,tasks:false,reports:false,findings:false};

const loc=()=>lang==='ar'?'ar-u-nu-latn':'en';
const fmtT=iso=>{const d=new Date(iso);if(isNaN(d))return '';return new Intl.DateTimeFormat(loc(),{dateStyle:'medium',timeStyle:'short'}).format(d)};
const rel=iso=>{const d=new Date(iso);if(isNaN(d))return '';const s=(d-Date.now())/1000,a=Math.abs(s),rf=new Intl.RelativeTimeFormat(loc(),{numeric:'auto'});
 if(a<3600)return rf.format(Math.round(s/60),'minute');if(a<86400)return rf.format(Math.round(s/3600),'hour');return rf.format(Math.round(s/86400),'day')};
const mem=id=>S.members.find(m=>m.id===id);
const mName=id=>{const m=mem(id);return m?m.name:(id||t('unassigned'))};
const role=m=>lang==='ar'?(m.role_ar||m.role_en||''):(m.role_en||'');
const mdesc=m=>lang==='ar'?(m.desc_ar||m.desc||''):(m.desc||'');
const openTasks=id=>S.tasks.filter(x=>x.assignee===id&&OPEN.includes(x.status));
const idle=m=>m.kind!=='founder'&&openTasks(m.id).length===0;
const hash=s=>{let h=0;for(const c of String(s))h=(h*31+c.charCodeAt(0))|0;return Math.abs(h)};
const look=m=>({skin:safeColor(m.skin,SKIN[hash(m.id)%SKIN.length]),hair:safeColor(m.hair,HAIR[hash(m.id+'h')%HAIR.length]),style:hash(m.id+'s')%3});
const shirt=m=>m.kind==='founder'?'#5a3828':dept(m.dept).c;
const byOrder=(a,b)=>(a.order??99)-(b.order??99)||String(a.name).localeCompare(b.name);

/* status + toast */
function setStatus(s){status=s;const msg={ok:'sv_ok',saving:'sv_saving',err:'sv_err',load:'sv_load',slow:'sv_slow',off:'sv_off'}[s];
 $('#svMsg').textContent=t(msg);$('#svDot').className='dot'+(s==='saving'||s==='load'?' busy':s==='ok'?'':' bad');renderStats()}
let tt;function toast(m){const e=$('#toast');e.textContent=m;e.classList.add('on');clearTimeout(tt);tt=setTimeout(()=>e.classList.remove('on'),2600)}

/* GitHub data layer, through this site's Worker (/api forwards to GitHub as the signed-in founder) */
let REPO='',CFG=null,WF=null;
async function api(method,path,body){
 const r=await fetch('/api/repos/'+REPO+path,{method,credentials:'same-origin',headers:method==='GET'?{}:{'x-hq':'1','content-type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});
 if(r.status===401){showSignIn();throw new Error(t('signed_out'))}
 if(!r.ok){let m='';try{m=(await r.json()).message||''}catch(e){}throw new Error(r.status+' '+m)}
 return r.status===204?null:r.json()}
const lbl=i=>(i.labels||[]).map(l=>typeof l==='string'?l:l.name);
const ST2L={waiting:'status:waiting',ready:'status:ready',progress:'status:in-progress',review:'status:in-review',merged:'status:merged',verified:'status:verified'};
const L2ST={'status:waiting':'waiting','status:ready':'ready','status:in-progress':'progress','status:in-review':'review'};
function bodyDesc(b){b=String(b||'');const w=b.match(/### What to do\s*\n([\s\S]*?)(?=\n### |$)/);const d=w?w[1]:b.split(/\n---\n/)[0];return d.replace(/^After:.*$/gmi,'').replace(/^Source:.*$/gmi,'').trim()}
function bodyAfter(b){const m=String(b||'').match(/^After:\s*(.+)$/mi);return m?[...m[1].matchAll(/#(\d+)/g)].map(x=>'#'+x[1]).join(', '):''}
const pickL=(L,p)=>{const x=L.find(l=>l.startsWith(p));return x?x.slice(p.length):''};
function toTask(i){const L=lbl(i),m=String(i.title).match(/^\[([^\]]{1,40})\]\s*(.*)$/);let st='waiting';for(const l of L)if(L2ST[l])st=L2ST[l];
 if(i.state==='closed')st=L.includes('status:verified')?'verified':'merged';
 return {id:'gh-'+i.number,issue:i.number,code:m?m[1]:'#'+i.number,title:m?m[2]:i.title,desc:bodyDesc(i.body),after:bodyAfter(i.body),status:st,
  assignee:pickL(L,'agent:'),runner:pickL(L,'run:'),priority:pickL(L,'priority:'),updatedAt:i.updated_at,_labels:L,_body:String(i.body||'')}}
function toFinding(i){const L=lbl(i),src=(String(i.body||'').match(/^Source:\s*(.+)$/mi)||[])[1]||'';
 return {id:'gh-'+i.number,issue:i.number,title:i.title,body:bodyDesc(i.body),source:src,by:pickL(L,'agent:')||(i.user&&i.user.login)||'',
  status:L.includes('finding:accepted')?'accepted':L.includes('finding:rejected')?'rejected':'proposed',at:i.created_at,_labels:L}}
function block(body,head){const s=String(body||''),k=s.search(new RegExp('^'+head,'m'));if(k<0)return null;const o={};
 for(const line of s.slice(k).split('\n').slice(1)){const m=line.match(/^\s*([a-z]+):\s*(.*)$/i);if(m)o[m[1].toLowerCase()]=m[2].trim();else if(!line.trim())break}return o}
function toReport(c){const n=+((String(c.issue_url).match(/\/(\d+)$/)||[])[1]||0),url=String(c.html_url||'');
 const r=block(c.body,'HQ REPORT');
 if(r)return {id:'c-'+c.id,agent:r.agent||'',status:['running','done','blocked','failed'].includes(r.status)?r.status:'done',ticket:r.task||('#'+n),session:r.session||'',summary:r.summary||'',outputs:r.outputs||'',evidence:r.evidence||'',at:c.created_at,url,by:(c.user&&c.user.login)||''};
 const a=block(c.body,'HQ AUTO-START');
 if(a)return {id:'c-'+c.id,agent:a.agent||'',status:'running',ticket:'#'+n,session:'GitHub Actions · '+(a.runner||''),summary:t('auto_started'),outputs:'',evidence:'',at:c.created_at,url,by:(c.user&&c.user.login)||''};
 return null}
async function list(path){let all=[];for(let p=1;p<=3;p++){const r=await api('GET',path+'&per_page=100&page='+p);all=all.concat(r);if(r.length<100)break}return all}
async function loadConfig(){const r=await api('GET','/issues?labels=hq%3Aconfig&state=open&per_page=5');const i=r.find(x=>!x.pull_request);if(!i)return null;
 const p=parseConfig(i.body);CFG={number:i.number,parsed:p,ok:p.ok,data:p.ok?p.data:null};return CFG}
async function loadAll(){
 const since=new Date(Date.now()-60*864e5).toISOString();
 const [tasks,finds,cfg,comments,wf]=await Promise.all([list('/issues?labels=hq%3Atask&state=all'),list('/issues?labels=hq%3Afinding&state=all'),loadConfig(),
  api('GET','/issues/comments?sort=created&direction=desc&per_page=100&since='+encodeURIComponent(since)),api('GET','/actions/workflows').catch(()=>null)]);
 S.tasks=tasks.filter(i=>!i.pull_request&&i.state_reason!=='not_planned').map(toTask);
 S.findings=finds.filter(i=>!i.pull_request&&i.state_reason!=='not_planned').map(toFinding);
 const taskSet=new Set(S.tasks.map(x=>x.issue));
 S.reports=comments.filter(c=>trustedReport(c,taskSet)).map(toReport).filter(Boolean);
 if(cfg&&!cfg.ok){setStatus('err');toast(t('cfg_bad'))}
 if(cfg&&cfg.ok){S.members=(cfg.data.members||[]).map(m=>({...m}));const ds=(cfg.data.departments||[]).map(d=>({...d,c:/^#[0-9a-f]{6}$/i.test(String(d.c))?d.c:'#888888'}));DEPTS=ds.length?ds:DEF_DEPTS.slice()}
 WF=wf&&wf.workflows?wf.workflows.map(w=>String(w.path).split('/').pop()):null;
 if(sel&&!mem(sel))sel=null;if(filter!=='all'&&!DEPTS.some(d=>d.id===filter))filter='all';
 S.meta={loadedAt:new Date().toISOString()};renderAll()}
const okState=()=>CFG&&!CFG.ok?'err':'ok';
async function saveConfig(mut){const c=await loadConfig();if(!c)throw new Error(t('no_config'));if(!c.ok)throw new Error(t('cfg_bad'));
 const data=c.data;for(const k of ['members','departments'])data[k]=data[k]||[];mut(data);
 await api('PATCH','/issues/'+c.number,{body:configBody(c.parsed,data)})}
// L-C: read the issue's current labels, then add and remove only what changes.
async function setLabels(n,wanted,managed){const cur=await api('GET','/issues/'+n),{add,remove}=labelChanges(lbl(cur),wanted(lbl(cur)),managed);
 if(add.length)await api('POST','/issues/'+n+'/labels',{labels:add});
 for(const l of remove)await api('DELETE','/issues/'+n+'/labels/'+encodeURIComponent(l))}
const cleanDoc=o=>{const c={...o};for(const k of Object.keys(c))if(k.startsWith('_')||['id','dirty','configDirty','updatedAt'].includes(k))delete c[k];return c};
function taskLabels(d,old){const keep=(old||[]).filter(l=>!/^(hq:task$|status:|agent:|run:|priority:)/.test(l));
 return [...keep,'hq:task',ST2L[d.status]||'status:waiting',...(d.assignee?['agent:'+d.assignee]:[]),...(d.runner?['run:'+d.runner]:[]),...(d.priority?['priority:'+d.priority]:[])]}
const taskBody=d=>(d.desc||'')+(d.after?'\n\nAfter: '+d.after:'');
async function put(path,data){const [col,id]=path.split('/');setStatus('saving');
 try{
  if(col==='tasks'){const old=S.tasks.find(x=>x.id===id),closed=['merged','verified'].includes(data.status);
   const openDeps=[...String(data.after||'').matchAll(/#(\d+)/g)].map(x=>+x[1]).filter(n=>S.tasks.some(k=>k.issue===n&&!['merged','verified'].includes(k.status)));
   if(data.status==='ready'&&openDeps.length){data={...data,status:'waiting'};toast(t('waits_on',{x:openDeps.map(n=>'#'+n).join(', ')}))}
   if(!old)await api('POST','/issues',{title:`[${data.code||'HQ'}] ${data.title}`,body:taskBody(data),labels:taskLabels(data,[])});
   else{await setLabels(old.issue,cur=>taskLabels(data,cur));
    const patch={};if(closed!==(['merged','verified'].includes(old.status))){patch.state=closed?'closed':'open';if(closed)patch.state_reason='completed'}
    if(data.title!==old.title||data.code!==old.code)patch.title=`[${data.code||old.code}] ${data.title}`;
    // Read the issue fresh so an edit made on GitHub since the last refresh is kept (review N-3).
    if((data.desc||'')!==(old.desc||'')||(data.after||'')!==(old.after||'')){const fresh=await api('GET','/issues/'+old.issue);patch.body=replaceDescription(fresh.body,data.desc,data.after)}
    if(Object.keys(patch).length)await api('PATCH','/issues/'+old.issue,patch)}}
  else if(col==='findings'){const old=S.findings.find(x=>x.id===id);
   if(!old)await api('POST','/issues',{title:data.title,body:(data.body||'')+(data.source?'\n\nSource: '+data.source:''),labels:['hq:finding',...(data.by?['agent:'+data.by]:[])]});
   else await setLabels(old.issue,cur=>[...cur.filter(l=>!l.startsWith('finding:')),...(data.status==='proposed'?[]:['finding:'+data.status])],/^finding:/)}
  else if(col==='members'||col==='departments')await saveConfig(cfg=>{const arr=cfg[col]=cfg[col]||[],k=arr.findIndex(x=>x.id===id),doc={id,...cleanDoc(data)};if(k>=0)arr[k]=doc;else arr.push(doc)});
  else if(col==='reports'){const n=parseInt(String(data.ticket||'').replace('#',''),10);if(!(n>0))throw new Error(t('pick_task'));
   await api('POST','/issues/'+n+'/comments',{body:['HQ REPORT','agent: '+data.agent,'task: #'+n,'status: '+data.status,'session: '+(data.session||''),
    'summary: '+String(data.summary||'').replace(/\s*\n\s*/g,' '),'outputs: '+(data.outputs||''),'evidence: '+(data.evidence||'')].join('\n')})}
  await loadAll();setStatus(okState());return true
 }catch(e){setStatus('err');toast(t('err_toast')+(e&&e.message||''));return false}}
async function del(path){const [col,id]=path.split('/');setStatus('saving');
 try{
  if(col==='tasks'||col==='findings'){const x=(col==='tasks'?S.tasks:S.findings).find(k=>k.id===id);if(x)await api('PATCH','/issues/'+x.issue,{state:'closed',state_reason:'not_planned'})}
  else if(col==='members'||col==='departments')await saveConfig(cfg=>{cfg[col]=(cfg[col]||[]).filter(x=>x.id!==id)});
  await loadAll();setStatus(okState());toast(t('deleted_toast'));return true
 }catch(e){setStatus('err');toast(t('err_toast')+(e&&e.message||''));return false}}
function showSignIn(){$('#signin').classList.add('on');$('#signin a').focus()}
const strip=o=>{const c={...o};delete c.id;return c};
const nid=p=>p+'-'+Date.now().toString(36)+Math.random().toString(36).slice(2,6);

/* static text */
function applyStatic(){document.documentElement.lang=lang;document.documentElement.dir=lang==='ar'?'rtl':'ltr';
 document.querySelectorAll('[data-t]').forEach(e=>e.textContent=t(e.dataset.t));$('#langBtn').textContent=lang==='ar'?'English':'العربية';setStatus(status)}

/* stats + chips */
function renderStats(){const ag=S.members.filter(m=>m.kind!=='founder').length,fo=S.members.filter(m=>m.kind==='founder').length;
 const act=S.reports.filter(r=>r.status==='running').length,op=S.tasks.filter(x=>OPEN.includes(x.status)||x.status==='waiting').length;
 const sv=status==='ok'?t('sv_ok'):status==='saving'?t('sv_saving'):status==='load'?t('sv_load'):t(status==='err'?'sv_err':status==='slow'?'sv_slow':'sv_off');
 $('#stats').innerHTML=[[act,'st_sessions'],[ag,'st_agents'],[fo,'st_founders'],[op,'st_open']].map(([n,k])=>`<div class="stat"><b>${n}</b><span>${esc(t(k))}</span></div>`).join('')+
 `<div class="stat"><b class="small"><span class="dot${status==='ok'?'':status==='saving'||status==='load'?' busy':' bad'}"></span>${esc(sv)}</b><span>${esc(t('st_saved'))}</span></div>`}
function renderChips(){const n=S.members.filter(m=>inFilter(m)).length;
 $('#chips').innerHTML=`<button class="chip" data-f="all" aria-pressed="${filter==='all'}">${esc(t('all'))}</button>`+DEPTS.map(d=>`<button class="chip" data-f="${esc(d.id)}" aria-pressed="${filter===d.id}"><i style="background:${d.c}"></i>${esc(dn(d))}</button>`).join('')+`<button class="chip" data-dact="new">${esc(t('new_dept'))}</button>`+
 (filter!=='all'?`<button class="chip" data-dact="edit">${esc(t('edit_dept'))}</button>`:'')+`<span class="count">${esc(t('in_view',{n}))}</span>`}
const roomOf=m=>m.kind==='founder'?'fd':idle(m)?'br':(DEPTS.some(d=>d.id===m.dept)?m.dept:(workDepts()[0]||DEPTS[0]).id);
const inFilter=m=>filter==='all'||m.dept===filter||(filter==='br'&&roomOf(m)==='br')||(filter==='fd'&&m.kind==='founder');

/* isometric office */
const TW=64,TH=32,WH=24,OY=56;let OX=14*32+20;
const P=(gx,gy,z=0)=>[(gx-gy)*TW/2+OX,(gx+gy)*TH/2+OY-z];
const pts=a=>a.map(p=>p.map(v=>v.toFixed(1)).join(',')).join(' ');
const mix=(c,p,b='var(--floor)')=>`color-mix(in srgb,${c} ${p}%,${b})`;
function box(x,y,w,d,h,c,z=0){h+=z;const top=[P(x,y,h),P(x+w,y,h),P(x+w,y+d,h),P(x,y+d,h)],l=[P(x,y+d,h),P(x+w,y+d,h),P(x+w,y+d,z),P(x,y+d,z)],r=[P(x+w,y,h),P(x+w,y+d,h),P(x+w,y+d,z),P(x+w,y,z)];
 return `<polygon points="${pts(l)}" style="fill:${mix(c,100,'#000')};filter:brightness(.82)"/><polygon points="${pts(r)}" style="fill:${c};filter:brightness(.68)"/><polygon points="${pts(top)}" style="fill:${c}"/>`}
function person(m,sx,sy,scale=1){const L=look(m),sh=shirt(m);
 const hair=L.style===0?`<path d="M-9.5,-38 a9.5,9.5 0 0 1 19,0 q-9,-4 -19,0z" fill="${L.hair}"/>`:L.style===1?`<path d="M-10,-36 a10,10 0 0 1 20,0 v6 h-3 v-7 q-7,-3 -14,0 v7 h-3z" fill="${L.hair}"/>`:`<path d="M-9.5,-39 a9.5,9.5 0 0 1 19,0z" fill="${L.hair}"/><circle cx="0" cy="-49" r="4.5" fill="${L.hair}"/>`;
 return `<g transform="translate(${sx.toFixed(1)},${sy.toFixed(1)}) scale(${scale})"><ellipse class="ring" rx="17" ry="7.5" fill="none" stroke="var(--rasp)" stroke-width="3"/><ellipse rx="12" ry="5" fill="#000" opacity=".16"/>
 <g class="bd"><path d="M-10,-4 v-17 a10,10 0 0 1 20,0 v17 a10,4 0 0 1 -20,0z" fill="${sh}"/><path d="M3,-30 a10,10 0 0 1 7,9 v17 a10,4 0 0 1 -5,3.4z" fill="#000" opacity=".18"/>
 <circle cy="-38" r="9.5" fill="${L.skin}"/><path d="M2,-46 a9.5,9.5 0 0 1 0,17 a12,12 0 0 0 0,-17z" fill="#000" opacity=".12"/>${hair}</g></g>`}
function renderOffice(){renderChips();const svg=$('#map'),ROOMS=rooms(),RV=Object.values(ROOMS);
 const maxX=Math.max(12,...RV.map(r=>r.x+r.w)),maxY=Math.max(14,...RV.map(r=>r.y+r.h));OX=maxY*TW/2+20;
 const W=(maxX+maxY)*TW/2+40,H=(maxX+maxY)*TH/2+OY+60;svg.setAttribute('viewBox',`0 0 ${W} ${H}`);
 let floors='',items=[],names='';
 const occ={};for(const m of [...S.members].sort(byOrder)){const r=roomOf(m);(occ[r]=occ[r]||[]).push(m)}
 for(const id of Object.keys(ROOMS)){const r=ROOMS[id],d=dept(id),dim=filter!=='all'&&filter!==id&&!(occ[id]||[]).some(inFilter)?' dim':'';
  const f=[P(r.x,r.y),P(r.x+r.w,r.y),P(r.x+r.w,r.y+r.h),P(r.x,r.y+r.h)];
  const wy=[P(r.x,r.y),P(r.x+r.w,r.y),P(r.x+r.w,r.y,WH),P(r.x,r.y,WH)],wx=[P(r.x,r.y),P(r.x,r.y+r.h),P(r.x,r.y+r.h,WH),P(r.x,r.y,WH)];
  const [lx,ly]=P(r.x+.35,r.y+r.h-.3),fs=Math.max(10,Math.min(14,(r.w-.7)*35.8/(Math.max(8,dn(d).length)*.6)));
  floors+=`<g class="room${dim}"><polygon points="${pts(f)}" style="fill:${mix(d.c,16)}"/><polygon points="${pts(wx)}" style="fill:${mix(d.c,42)}"/><polygon points="${pts(wy)}" style="fill:${mix(d.c,58)}"/>
  <polyline points="${pts([P(r.x,r.y+r.h,WH),P(r.x,r.y,WH),P(r.x+r.w,r.y,WH)])}" fill="none" style="stroke:${mix(d.c,25,'#fff')}" stroke-width="2"/>
  <text transform="matrix(.894,.447,-.894,.447,${lx.toFixed(1)},${ly.toFixed(1)})" font-size="${fs}" font-weight="700" style="fill:${mix(d.c,80,'var(--ink)')};stroke:none">${esc(dn(d))}</text></g>`;
  if(id==='br'){items.push({k:r.x+r.y+.9,s:box(r.x+.3,r.y+.35,2.4,.55,18,'var(--wood)')+box(r.x+.5,r.y+.4,.35,.3,26,'#e9e2dc')});items.push({k:r.x+r.w+r.y,s:box(r.x+r.w-1.9,r.y+.35,1.5,.7,9,'#c98fa4')})}
  const list=occ[id]||[],cols=Math.max(1,Math.floor((r.w-.4)/1.5));
  list.forEach((m,i)=>{const gx=r.x+.85+(i%cols)*1.5,gy=r.y+(id==='br'?1.6:1.3)+Math.floor(i/cols)*1.4,dm=inFilter(m)?'':' dim';
   if(id!=='br')items.push({k:gx+gy-.8,dm,s:box(gx-.45,gy-.95,.9,.42,13,'var(--wood)')+box(gx-.26,gy-.9,.52,.07,15,'#3a3236',13)});
   const [sx,sy]=P(gx,gy);items.push({k:gx+gy,dm,s:`<g class="who${sel===m.id?' sel':''}" data-id="${esc(m.id)}" tabindex="0" role="button" aria-label="${esc(m.name+', '+role(m))}"><title>${esc(m.name+' · '+role(m))}</title>${person(m,sx,sy)}</g>`});
   names+=`<text class="${dm.trim()}" x="${sx.toFixed(1)}" y="${(sy+19).toFixed(1)}" text-anchor="middle" font-size="14" font-weight="700" style="fill:var(--ink)">${esc(m.name)}</text>`})}
 items.sort((a,b)=>a.k-b.k);
 svg.innerHTML=floors+items.map(i=>i.dm?`<g class="dim">${i.s}</g>`:i.s).join('')+`<g pointer-events="none">${names}</g>`}

/* drawer */
const kit=m=>{const d=dept(m.dept);return {skills:[...new Set([...lines(m.skills),...lines(d.skills)])],resources:[...new Set([...lines(m.resources),...lines(d.resources)])],own:lines(m.skills).length+lines(m.resources).length,d}};
function kitHtml(m){const d=dept(m.dept),row=(arr,from)=>arr.map(s=>`<span class="st" style="margin:2px">${esc(s)}</span>`).join('')+(from&&arr.length?` <span class="empty">${esc(t('from_dept',{d:dn(d)}))}</span>`:'');
 const a=row(lines(m.skills),0)+row(lines(d.skills),1),b=row(lines(m.resources),0)+row(lines(d.resources),1);
 return a||b?`${a?`<div>${esc(t('k_skills'))}: ${a}</div>`:''}${b?`<div>${esc(t('k_res'))}: ${b}</div>`:''}`:esc(t('no_kit'))}
function avatarSvg(m){return `<svg viewBox="-32 -60 64 72" aria-hidden="true">${person(m,0,0,1.05)}</svg>`}
function renderDrawer(){const dr=$('#drawer'),m=sel&&mem(sel);if(!m){dr.classList.remove('on');dr.innerHTML='';return}
 const d=dept(m.dept),ot=openTasks(m.id),lastR=S.reports.filter(r=>r.agent===m.id).sort((a,b)=>String(b.at).localeCompare(String(a.at)))[0];
 let body;
 if(tab==='work')body=`<dl class="kv"><div><dt>${esc(t('f_desc'))}</dt><dd>${esc(mdesc(m))}</dd></div>${m.kind==='founder'?`<div><dd>${esc(t('founder_note'))}</dd></div>`:`
 <div><dt>${esc(t('f_current'))}</dt><dd>${ot.length?ot.map(x=>`<div class="task-mini"><b>${esc(x.code)}</b> ${esc(x.title)}<br><span class="st">${esc(t('c_'+x.status))}</span></div>`).join(''):esc(t('none_open'))}</dd></div>
 <div><dt>${esc(t('f_persona'))}</dt><dd>${esc(m.persona||'')}</dd></div>
 <div><dt>${esc(t('f_kit'))}</dt><dd>${kitHtml(m)}</dd></div>`}</dl>
 <div class="acts">${m.kind==='founder'?'':`<button class="btn pri" id="dAssign">${esc(t('assign'))}</button><button class="btn" id="dBrief">${esc(t('copy_brief'))}</button>`}<button class="btn" id="dEdit">${esc(t('edit_role'))}</button></div>`;
 else body=`<dl class="kv"><div><dt>${esc(t('f_agent'))}</dt><dd>${m.agent?`<code>.claude/agents/${esc(m.agent)}.md</code>`:'—'}</dd></div><div><dt>${esc(t('f_model'))}</dt><dd>${esc(m.model||'—')}</dd></div>
 <div><dt>${esc(t('f_session'))}</dt><dd>${m.session?`<code>${esc(m.session)}</code>`:esc(t('no_session'))}</dd></div>
 <div><dt>${esc(t('last_report'))}</dt><dd>${lastR?`<span class="st ${esc(lastR.status)}">${esc(t('s_'+lastR.status))}</span> ${esc(rel(lastR.at))}<br>${esc(lastR.summary||'')}`:esc(t('no_report'))}</dd></div></dl>
 <div class="acts"><button class="btn" id="dEdit">${esc(t('edit_role'))}</button></div>`;
 dr.innerHTML=`<div class="dh">${avatarSvg(m)}<div><h2>${esc(m.name)}</h2><p>${esc(role(m))}</p><span class="chip" style="min-height:28px;margin-top:4px"><i style="background:${d.c}"></i>${esc(dn(d))}</span></div><button class="x" id="dClose" aria-label="${esc(t('close'))}">×</button></div>
 <div class="tabs" role="tablist"><button role="tab" data-tab="work" aria-selected="${tab==='work'}">${esc(t('tab_work'))}</button><button role="tab" data-tab="model" aria-selected="${tab==='model'}">${esc(t('tab_model'))}</button></div>${body}`;
 dr.classList.add('on')}
function openMember(id){sel=id;tab='work';renderOffice();renderDrawer();$('#dClose')?.focus()}

/* modal helpers */
const fld=(id,label,val,type='text',opts)=>`<div class="f"><label for="${id}">${esc(label)}</label>${type==='textarea'?`<textarea id="${id}">${esc(val)}</textarea>`:type==='select'?`<select id="${id}">${opts.map(([v,l])=>`<option value="${esc(v)}"${String(v)===String(val??'')?' selected':''}>${esc(l)}</option>`).join('')}</select>`:`<input id="${id}" type="${type}" value="${esc(val)}">`}</div>`;
const val=id=>($('#'+id)?.value??'').trim();
let onSave=null,onDel=null;
function modal(title,html,save,delFn){$('#mbox').innerHTML=`<h2>${esc(title)}</h2><form id="mform">${html}<div class="mfoot">${delFn?`<button type="button" class="btn ghost del" id="mDel">${esc(t('del'))}</button>`:''}<button type="button" class="btn" id="mCancel">${esc(t('cancel'))}</button>${save?`<button class="btn pri">${esc(t('save'))}</button>`:''}</div></form>`;
 onSave=save;onDel=delFn;$('#modal').classList.add('on');$('#mbox').querySelector('input,select,textarea,button')?.focus()}
const closeModal=()=>{$('#modal').classList.remove('on');onSave=onDel=null};
const memberOpts=(blank=true)=>[...(blank?[['',t('unassigned')]]:[]),...S.members.filter(m=>m.kind!=='founder').sort(byOrder).map(m=>[m.id,m.name+' · '+role(m)])];
const statusOpts=()=>COLS.map(c=>[c,t('c_'+c)]);
const prOpts=[['P0','P0'],['P1','P1'],['P2','P2'],['P3','P3']];
const runOpts=()=>[['claude',t('r_claude')],['codex',t('r_codex')]];

function memberForm(m){const isNew=!m;m=m||{kind:'agent',dept:'eng',model:'sonnet'};
 modal(t(isNew?'new_member':'edit_member'),fld('mName',t('name'),m.name)+`<div class="row2">${fld('mRoleEn',t('role_en'),m.role_en)}${fld('mRoleAr',t('role_ar'),m.role_ar)}</div>
 <div class="row2">${fld('mDept',t('dept'),m.dept,'select',DEPTS.filter(d=>d.id!=='br').map(d=>[d.id,dn(d)]))}${fld('mKind',t('kind'),m.kind,'select',[['agent',t('k_agent')],['founder',t('k_founder')]])}</div>
 ${fld('mDesc',t('desc_en'),m.desc,'textarea')}${fld('mDescAr',t('desc_ar'),m.desc_ar,'textarea')}${fld('mPersona',t('f_persona'),m.persona,'textarea')}
 <div class="row2">${fld('mAgent',t('f_agent')+' (.claude/agents/…)',m.agent)}${fld('mModel',t('f_model'),m.model,'select',[['opus','opus'],['sonnet','sonnet'],['haiku','haiku'],['inherit','inherit']])}</div>${fld('mSession',t('f_session'),m.session)}
 ${fld('mSkills',t('d_skills'),lines(m.skills).join('\n'),'textarea')}${fld('mRes',t('d_resources'),lines(m.resources).join('\n'),'textarea')}`,
 async()=>{const name=val('mName');if(!name)return;const id=m.id||nid(name.toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'')||'member');
  const doc={...strip(m),name,role_en:val('mRoleEn'),role_ar:val('mRoleAr'),dept:val('mDept'),kind:val('mKind'),desc:val('mDesc'),desc_ar:val('mDescAr'),persona:val('mPersona'),agent:val('mAgent'),model:val('mModel'),session:val('mSession'),skills:lines(val('mSkills')),resources:lines(val('mRes')),configDirty:true,order:m.order??(S.members.length+1)};
  if(await put('members/'+id,doc)){closeModal();toast(t('saved_toast'));sel=id;renderDrawer()}},
 isNew?null:async()=>{if(await del('members/'+m.id)){closeModal();sel=null;renderDrawer()}})}
function taskForm(x,preset){const isNew=!x;x=x||{status:preset||'ready',priority:'P1',assignee:''};
 modal(t(isNew?'new_task':'edit_task'),`<div class="row2">${fld('tCode',t('code'),x.code||('HQ-'+(S.tasks.length+1)))}${fld('tPr',t('priority'),x.priority,'select',prOpts)}</div>${fld('tTitle',t('title'),x.title)}${fld('tDesc',t('desc'),x.desc,'textarea')}
 <div class="row2">${fld('tStatus',t('status'),x.status,'select',statusOpts())}${fld('tWho',t('assignee'),x.assignee,'select',memberOpts())}</div><div class="row2">${fld('tRun',t('runner'),x.runner||'claude','select',runOpts())}${fld('tAfter',t('after'),x.after||'')}</div><p class="empty">${esc(t('after_hint'))}</p>`,
 async()=>{const title=val('tTitle');if(!title)return;const id=x.id||nid('t');
  if(await put('tasks/'+id,{...strip(x),code:val('tCode'),title,desc:val('tDesc'),priority:val('tPr'),status:val('tStatus'),assignee:val('tWho'),runner:val('tRun'),after:(val('tAfter').match(/#?\d+/g)||[]).map(s=>'#'+s.replace('#','')).join(', '),dirty:true,updatedAt:new Date().toISOString()})){closeModal();toast(t('saved_toast'))}},
 isNew?null:async()=>{if(await del('tasks/'+x.id))closeModal()})}
function assignForm(m){const opts=[['__new',t('new_task_opt')],...S.tasks.filter(x=>!['merged','verified'].includes(x.status)).map(x=>[x.id,`${x.code} · ${x.title}${x.assignee&&x.assignee!==m.id?' ('+mName(x.assignee)+')':''}`])];
 modal(t('assign')+': '+m.name,fld('aTask',t('pick_task'),'__new','select',opts)+fld('aTitle',t('new_title'),'')+fld('aDesc',t('desc'),'','textarea')+fld('aRun',t('runner'),'claude','select',runOpts()),
 async()=>{const pick=val('aTask'),now=new Date().toISOString(),runner=val('aRun');
  if(pick==='__new'){const title=val('aTitle');if(!title)return;if(await put('tasks/'+nid('t'),{code:'HQ-'+(S.tasks.length+1),title,desc:val('aDesc'),priority:'P1',status:'ready',assignee:m.id,runner,dirty:true,updatedAt:now})){closeModal();toast(t('saved_toast'))}}
  else{const x=S.tasks.find(k=>k.id===pick);if(!x)return;if(await put('tasks/'+x.id,{...strip(x),assignee:m.id,runner,dirty:true,status:x.status==='waiting'?'ready':x.status,updatedAt:now})){closeModal();toast(t('saved_toast'))}}})}
function brief(m){const ot=openTasks(m.id),x=ot[0],n=x&&parseInt(x.issue,10)>0?parseInt(x.issue,10):0,ref=n?`GitHub task #${n}`:(x?`task ${x.code}`:'');
 const role=`${m.name} (${m.role_en||''}), role file .claude/agents/${m.agent||'?'}.md`;
 const how=!x?[]:x.runner==='codex'?[`Run with Codex: in Codex, pick the Sweets-Home repository and say: "Work on ${ref} as ${role}. Follow AGENTS.md and docs/hq/shared-tasks.md."`]:
  [n?`Run with Claude from GitHub: comment on issue #${n}: "@claude work on this task as the ${m.agent} agent, following docs/hq/shared-tasks.md."`:`Not on GitHub yet: ask Claude to "sync the HQ" first, or run it from the Claude app.`,
   `Or from the Claude app: "Use the ${m.agent} agent to work on ${ref}, following docs/hq/shared-tasks.md."`];
 const K=kit(m);
 return [`${m.name} · ${m.role_en||''}   Model: ${m.model||'inherit'}`,'',
 x?`Task ${x.code}${n?' (#'+n+')':''}: ${x.title}\nPriority: ${x.priority||'P1'}${x.after?'\nStarts after: '+x.after:''}\n${x.desc||''}`:`No task is assigned yet. Role: ${m.desc||''}`,'',
 ...(K.skills.length?[`Skills: ${K.skills.join(', ')}`]:[]),...(K.resources.length?[`Resources: ${K.resources.join('; ')}`]:[]),...(K.skills.length||K.resources.length?['']:[]),...how,'',
 'Rules: claim the task first, follow AGENTS.md and the lane file (admission, exclusive paths, test first, one task per branch and PR, handoff note), and finish with an HQ REPORT comment. Never handle live or production keys.'].join('\n')}
async function copyBrief(m){const b=brief(m);try{await navigator.clipboard.writeText(b);toast(t('copied'))}catch(e){modal(t('copy_manual'),fld('bTxt','',b,'textarea'),null);$('#bTxt').style.minHeight='260px';$('#bTxt').select()}}
function reportForm(){modal(t('new_report'),`<div class="row2">${fld('rAgent',t('r_agent'),'','select',memberOpts(false))}${fld('rStatus',t('th_status'),'done','select',['running','done','blocked','failed'].map(s=>[s,t('s_'+s)]))}</div>
 <div class="row2">${fld('rTicket',t('r_ticket'),'','select',S.tasks.filter(x=>x.issue).map(x=>['#'+x.issue,`#${x.issue} · ${x.code} · ${x.title}`]))}${fld('rSession',t('r_session'),'')}</div>${fld('rSummary',t('r_summary'),'','textarea')}${fld('rOutputs',t('r_outputs'),'')}${fld('rEvidence',t('r_evidence'),'')}`,
 async()=>{const summary=val('rSummary');if(!summary)return;if(await put('reports/'+nid('r'),{agent:val('rAgent'),status:val('rStatus'),ticket:val('rTicket'),session:val('rSession'),summary,outputs:val('rOutputs'),evidence:val('rEvidence'),at:new Date().toISOString()})){closeModal();toast(t('saved_toast'))}})}
function findingForm(){modal(t('new_finding'),fld('fTitle',t('fi_title'),'')+fld('fBody',t('fi_body'),'','textarea')+`<div class="row2">${fld('fBy',t('fi_by'),'sami','select',memberOpts(false))}${fld('fSrc',t('fi_source'),'')}</div>`,
 async()=>{const title=val('fTitle');if(!title)return;if(await put('findings/'+nid('f'),{title,body:val('fBody'),by:val('fBy'),source:val('fSrc'),status:'proposed',at:new Date().toISOString()})){closeModal();toast(t('saved_toast'))}})}

function deptForm(d){const isNew=!d;d=d||{c:'#3f7fbf',skills:[],resources:[]};const special=d.id==='fd'||d.id==='br';
 modal(t(isNew?'new_dept':'edit_dept'),`<div class="row2">${fld('dEn',t('dept_en'),d.en)}${fld('dAr',t('dept_ar'),d.ar)}</div>${fld('dColor',t('color'),d.c,'color')}
 ${fld('dSkills',t('d_skills'),lines(d.skills).join('\n'),'textarea')}${fld('dRes',t('d_resources'),lines(d.resources).join('\n'),'textarea')}<p class="empty">${esc(t('dept_note'))}</p>`,
 async()=>{const en=val('dEn');if(!en)return;const id=d.id||nid(en.toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'')||'dept');
  const c=/^#[0-9a-f]{6}$/i.test(val('dColor'))?val('dColor'):'#3f7fbf';
  if(await put('departments/'+id,{...strip(d),en,ar:val('dAr'),c,skills:lines(val('dSkills')),resources:lines(val('dRes')),order:d.order??(60+DEPTS.length),configDirty:true})){closeModal();toast(t('saved_toast'));filter=id;renderOffice()}},
 isNew||special?null:async()=>{if(S.members.some(m=>m.dept===d.id)){toast(t('dept_busy'));return}if(await del('departments/'+d.id)){closeModal();filter='all';renderOffice()}})}

/* tasks */
function renderTasks(){$('#board').innerHTML=COLS.map(c=>{const list=S.tasks.filter(x=>x.status===c).sort((a,b)=>String(a.priority).localeCompare(String(b.priority))||String(a.code).localeCompare(String(b.code)));
 return `<div class="col" data-col="${c}"><div class="colh"><h2>${esc(t('c_'+c))}</h2><span>${list.length}</span><button data-add="${c}" aria-label="${esc(t('add_task')+': '+t('c_'+c))}">+</button></div>
 ${list.map(x=>{const m=mem(x.assignee),n=parseInt(x.issue,10),gh=n>0?`<a class="gh" href="https://github.com/Sweets-Home/Sweets-Home/issues/${n}" target="_blank" rel="noopener">#${n}</a>`:(['merged','verified'].includes(x.status)?'':`<span class="gh off">${esc(t('not_on_gh'))}</span>`);
 return `<div class="card" draggable="true" data-task="${esc(x.id)}" tabindex="0" role="button"><div class="top"><span>${esc(x.code)}</span>${gh}<span class="pr ${safePriority(x.priority).toLowerCase()}">${esc(safePriority(x.priority))}</span></div><h3>${esc(x.title)}</h3><p>${esc(x.desc)}</p>${x.after?`<div class="aft">${esc(t('after_card',{x:x.after}))}</div>`:''}
 <div class="who-l"><span class="av" style="background:${m?shirt(m):'#999'}">${esc((m?m.name:'?').slice(0,1))}</span>${esc(m?m.name:t('unassigned'))}${x.runner==='claude'||x.runner==='codex'?`<span class="run ${x.runner}">${esc(t('r_'+x.runner))}</span>`:''}</div></div>`}).join('')||`<div class="empty">${esc(t('no_cards'))}</div>`}</div>`}).join('')}

/* sessions */
function renderSessions(){const rs=[...S.reports].sort((a,b)=>String(b.at).localeCompare(String(a.at)));
 $('#reports').innerHTML=`<thead><tr><th>${esc(t('th_agent'))}</th><th>${esc(t('th_status'))}</th><th>${esc(t('th_session'))}</th><th>${esc(t('th_time'))}</th><th>${esc(t('th_summary'))}</th><th>${esc(t('th_evidence'))}</th><th></th></tr></thead><tbody>`+
 (rs.length?rs.map(r=>`<tr><td><b>${esc(mName(r.agent))}</b>${r.by?`<br><span style="color:var(--mute);font-size:13px">${esc(t('by_user',{u:r.by}))}</span>`:''}${r.ticket?`<br><span class="st">${esc(r.ticket)}</span>`:''}</td><td><span class="st ${esc(r.status)}">${esc(t('s_'+r.status))}</span></td><td><code>${esc(r.session||'—')}</code></td>
 <td class="t" title="${esc(fmtT(r.at))}">${esc(rel(r.at))}<br>${esc(fmtT(r.at))}</td><td>${esc(r.summary)}${r.outputs?`<br><span style="color:var(--mute);font-size:14px">${esc(r.outputs)}</span>`:''}</td><td style="font-size:14px">${esc(r.evidence||'')}</td>
 <td>${r.url&&r.url.startsWith('https://github.com/')?`<a class="gh" href="${esc(r.url)}" target="_blank" rel="noopener">GitHub</a>`:''}</td></tr>`).join(''):`<tr><td colspan="7" class="empty">${esc(t('no_reports'))}</td></tr>`)+'</tbody>'}

/* learning */
function renderLearning(){const fs=[...S.findings].sort((a,b)=>String(b.at).localeCompare(String(a.at)));
 $('#findings').innerHTML=fs.length?fs.map(f=>`<article class="box"><div><span class="st ${esc(f.status)}">${esc(t('s_'+f.status))}</span></div><h3>${esc(f.title)}</h3><p>${esc(f.body)}</p>
 <p class="meta">${esc(mName(f.by))}${f.source?' · '+esc(f.source):''} · ${esc(rel(f.at))}</p>
 <div class="acts">${f.status!=='accepted'?`<button class="btn sm" data-fa="accepted" data-f="${esc(f.id)}">${esc(t('accept'))}</button>`:`<button class="btn sm pri" data-ftask="${esc(f.id)}">${esc(t('to_task'))}</button>`}${f.status!=='rejected'?`<button class="btn sm" data-fa="rejected" data-f="${esc(f.id)}">${esc(t('reject'))}</button>`:''}<button class="btn ghost sm" data-fdel="${esc(f.id)}">${esc(t('del'))}</button></div></article>`).join(''):`<p class="empty">${esc(t('no_findings'))}</p>`}

/* connect */
function renderConnect(){const last=[...S.reports].sort((a,b)=>String(b.at).localeCompare(String(a.at)))[0],M=S.meta||{},has=f=>WF?WF.includes(f):null;
 const cards=[['k_people',S.members.length?'ready':'off',t('d_people',{n:S.members.length})],
  ['k_tasks',M.loadedAt?'on':'off',t('d_tasks',{n:S.tasks.length,t:M.loadedAt?rel(M.loadedAt):t('never')})],
  ['k_reports',last?'on':'off',last?t('d_reports_on',{n:S.reports.length,t:rel(last.at)}):t('d_reports_off')],
  ['k_auto',has('hq-auto.yml')?'on':'off',t(has('hq-auto.yml')?'d_auto_on':'d_auto_off')],
  ['k_claude',has('claude.yml')?'on':'off',t(has('claude.yml')?'d_claude_on':'d_claude_off')],
  ['k_codex','ready',t('d_codex')]];
 $('#conn').innerHTML=cards.map(([k,s,d])=>`<article class="box"><div><span class="st ${s==='ready'?'on':s}">${esc(t(s==='ready'?'ready':s))}</span></div><h3>${esc(t(k))}</h3><p>${esc(d)}</p></article>`).join('')}

function renderAll(){applyStatic();renderStats();renderOffice();renderTasks();renderSessions();renderLearning();renderConnect();renderDrawer()}

/* routing */
const VIEWS=['office','tasks','sessions','learning','connect'];
function route(){const v=VIEWS.includes(location.hash.slice(1))?location.hash.slice(1):'office';
 VIEWS.forEach(x=>{$('#v-'+x).classList.toggle('on',x===v)});if(v!=='office'&&sel){sel=null;renderOffice();renderDrawer()}document.querySelectorAll('#nav button').forEach(b=>b.toggleAttribute('aria-current',b.dataset.v===v)&&b.setAttribute('aria-current','page'))}
window.addEventListener('hashchange',route);

/* events */
$('#nav').addEventListener('click',e=>{const b=e.target.closest('button');if(b){location.hash=b.dataset.v}});
$('#langBtn').addEventListener('click',()=>{lang=lang==='ar'?'en':'ar';try{localStorage.setItem('hq-lang',lang)}catch(e){}renderAll()});
$('#chips').addEventListener('click',e=>{const a=e.target.closest('[data-dact]');if(a)return deptForm(a.dataset.dact==='edit'?dept(filter):null);const b=e.target.closest('[data-f]');if(b){filter=b.dataset.f;renderOffice()}});
const pick=e=>{const g=e.target.closest('.who');if(g)openMember(g.dataset.id)};
$('#map').addEventListener('click',pick);
$('#map').addEventListener('keydown',e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();pick(e)}});
$('#newEmp').addEventListener('click',()=>memberForm(null));
$('#drawer').addEventListener('click',e=>{const m=mem(sel);if(!m)return;
 if(e.target.closest('#dClose')){sel=null;renderOffice();renderDrawer();return}
 const tb=e.target.closest('[data-tab]');if(tb){tab=tb.dataset.tab;renderDrawer();return}
 if(e.target.closest('#dAssign'))assignForm(m);else if(e.target.closest('#dBrief'))copyBrief(m);else if(e.target.closest('#dEdit'))memberForm(m)});
$('#modal').addEventListener('click',e=>{if(e.target.id==='modal'||e.target.closest('#mCancel'))closeModal();else if(e.target.closest('#mDel')){const b=e.target.closest('#mDel');if(b.dataset.sure){onDel&&onDel()}else{b.dataset.sure='1';b.textContent=t('yes_del')}}});
$('#modal').addEventListener('submit',e=>{e.preventDefault();onSave&&onSave()});
document.addEventListener('keydown',e=>{if(e.key==='Escape'){if($('#modal').classList.contains('on'))closeModal();else if(sel){sel=null;renderOffice();renderDrawer()}}});
$('#board').addEventListener('keydown',e=>{const c=e.target.closest('[data-task]');if(c&&e.target===c&&(e.key==='Enter'||e.key===' ')){e.preventDefault();taskForm(S.tasks.find(x=>x.id===c.dataset.task))}});
$('#board').addEventListener('click',e=>{if(e.target.closest('a'))return;const a=e.target.closest('[data-add]');if(a)return taskForm(null,a.dataset.add);const c=e.target.closest('[data-task]');if(c)taskForm(S.tasks.find(x=>x.id===c.dataset.task))});
$('#board').addEventListener('dragstart',e=>{const c=e.target.closest('[data-task]');if(c){dragId=c.dataset.task;e.dataTransfer.effectAllowed='move'}});
$('#board').addEventListener('dragover',e=>{const c=e.target.closest('.col');if(c&&dragId){e.preventDefault();document.querySelectorAll('.col.over').forEach(x=>x!==c&&x.classList.remove('over'));c.classList.add('over')}});
$('#board').addEventListener('drop',async e=>{const c=e.target.closest('.col');document.querySelectorAll('.col.over').forEach(x=>x.classList.remove('over'));if(!c||!dragId)return;e.preventDefault();
 const x=S.tasks.find(k=>k.id===dragId);dragId=null;if(x&&x.status!==c.dataset.col)await put('tasks/'+x.id,{...strip(x),status:c.dataset.col,dirty:true,updatedAt:new Date().toISOString()})});
$('#board').addEventListener('dragend',()=>{dragId=null;document.querySelectorAll('.col.over').forEach(x=>x.classList.remove('over'))});
$('#addReport').addEventListener('click',reportForm);
$('#addFinding').addEventListener('click',findingForm);
$('#findings').addEventListener('click',async e=>{const a=e.target.closest('[data-fa]'),tk=e.target.closest('[data-ftask]'),d=e.target.closest('[data-fdel]');
 if(a){const f=S.findings.find(k=>k.id===a.dataset.f);if(f)put('findings/'+f.id,{...strip(f),status:a.dataset.fa})}
 else if(tk){const f=S.findings.find(k=>k.id===tk.dataset.ftask);if(f)taskForm(null,'waiting'),$('#tTitle').value=f.title,$('#tDesc').value=f.body||'',$('#tPr').value='P2'}
 else if(d){if(d.dataset.sure)del('findings/'+d.dataset.fdel);else{d.dataset.sure='1';d.textContent=t('yes_del')}}});

$('#signout').addEventListener('click',async()=>{try{await fetch('/auth/logout',{method:'POST',headers:{'x-hq':'1'},credentials:'same-origin'})}catch(e){}location.reload()});

/* boot: who is signed in, then everything from GitHub; refresh every minute while the tab is visible */
route();renderAll();
(async()=>{let me=null;
 try{const r=await fetch('/auth/me',{credentials:'same-origin'});me=r.ok?await r.json():null}catch(e){}
 if(!me){setStatus('off');showSignIn();return}
 REPO=me.repo;$('#who').textContent=me.login;
 try{await loadAll();setStatus(okState())}catch(e){setStatus('err');toast(t('err_toast')+(e&&e.message||''))}
 setInterval(()=>{if(document.hidden||$('#modal').classList.contains('on')||status==='saving')return;loadAll().then(()=>{if(status!==okState())setStatus(okState())}).catch(()=>setStatus('err'))},60000);
})();
}
