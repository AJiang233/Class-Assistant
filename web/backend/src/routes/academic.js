import { withAuth } from '../middleware/auth.js';
import { ConsentModel } from '../models/consentModel.js';
import { SettingModel } from '../models/settingModel.js';
import { error, jsonResponse } from '../utils/response.js';

const PREFIX = '/api/academic/';

/**
 * 教务系统路由 —— 只做转发。
 *
 * 访问教务系统的实现（接口清单、CAS 代登录复刻、字段归一化、缓存决策、教务那几张表）
 * 已经整体挪到独立的私有 Worker `class-assistant-private-api`，本仓库不再包含这部分代码。
 * 这里只负责：认过登录态 → 把身份与原始请求交给那个 Worker → 把它的响应原样回给前端。
 *
 * 三条设计约束，都是为了「拆出去」这一步对上层零影响：
 *
 *   1. **路径与响应体逐字不变**。私有 Worker 监听的正是 /api/academic/*，用的也是同一套
 *      success / error 信封与错误码（ACADEMIC_EXPIRED / ACADEMIC_UNREACHABLE / NOT_BOUND …），
 *      所以前端 assets/js/academic.js、安卓的离线预热清单、以及所有已缓存的数据都不用动。
 *   2. **不经过公网**。走 Service Binding（绑定名 ACADEMIC_API），请求直接调到那个 Worker，
 *      它自己没有 workers.dev 子域、也没有任何 route，公网上不存在入口。绑定之外还带一个
 *      共享的 INTERNAL_TOKEN —— 万一哪天误配了一条公开路由，没有令牌照样进不来。
 *   3. **鉴权仍然在这里**。withAuth 解 JWT 并从库中载入最新用户，再把 id 与学号通过请求头
 *      传过去；私有 Worker 不再重复校验登录态。
 *
 * 路由清单（方法与查询参数的含义见私有仓）：
 * - GET    /api/academic/status     绑定状态 + 已缓存学期
 * - POST   /api/academic/bind          确认预览（previewToken, confirmed, acknowledged?）
 * - POST   /api/academic/bind/preview 校验会话并返回身份
 * - POST   /api/academic/login/preview 学号密码登录后预览（student_id, password）
 * - POST   /api/academic/mfa/send   下发二次验证码（body: { token }）
 * - POST   /api/academic/mfa/verify/preview 验证后预览（token, code）
 * - DELETE /api/academic/bind       解绑并清缓存
 * - GET    /api/academic/timetable  课表（?xnxq= 学期，?refresh=1 强制重抓）
 * - GET    /api/academic/credits    学业达成 / 学分（?refresh=1 强制重抓）
 * - GET    /api/academic/grades     课程成绩（?xnxq= 学期，省略/留空 = 全部学期；?refresh=1 强制重抓）
 */
export async function academicRoutes(request, env, ctx) {
  if (!new URL(request.url).pathname.startsWith(PREFIX)) return null;
  return withAuth(forwardToAcademicService)(request, env, ctx);
}

/**
 * 把请求转发给私有 Worker。
 *
 * 不该匹配的路径（比如 /api/academic/does-not-exist）也一并转过去：那边没认领时返回的
 * 404 与本站的 404 是同一个响应体，所以「接口不存在」这个行为与拆分前一致。
 */
async function forwardToAcademicService(request, env, user) {
  const binding = env.ACADEMIC_API;
  if (!binding) {
    // 兜底：某个环境没配这条绑定（production 与 preview 现在都配了，防的是将来新加的环境）。
    // 这里给一个明确的 503，而不是让「读 undefined 的方法」变成 500 —— 前端能把这一档和
    // 「服务端崩了」分开。
    console.error('未绑定 ACADEMIC_API：教务功能在该环境下不可用');
    return jsonResponse(error('教务功能暂时不可用，请稍后重试', 'ACADEMIC_UNAVAILABLE'), 503);
  }

  const token = env.INTERNAL_TOKEN;
  if (!token) {
    console.error('未配置 INTERNAL_TOKEN，无法调用教务服务');
    return jsonResponse(error('服务端暂时不可用，请联系管理员', 'SERVER_MISCONFIGURED'), 500);
  }

  const url = new URL(request.url);

  // ---- 全局紧急停用开关（issue #106）----
  // 放在配置检查之后、consent 之前：环境没配好时先报配置；停用时连 consent 都不用查，
  // 更不去调用私有 Worker —— 「管理员主动止血」和「私有 Worker 自己挂了」对用户是两回事，
  // 前者得给出明确的维护文案与 FEATURE_DISABLED 码，而不是一坨 503 ACADEMIC_UNAVAILABLE。
  // 按路径前缀选 provider：目前只有 /api/academic/* 会走到这里，等学习通路由接入
  // （/api/chaoxing/*）时这处不用再改。
  const feature = url.pathname.startsWith('/api/chaoxing/') ? 'chaoxing' : 'academic';
  if (!(await new SettingModel(env.DB).isEnabled(feature))) {
    return jsonResponse(
      {
        success: false,
        error: '该功能正在维护中，请稍后再试',
        code: 'FEATURE_DISABLED',
        // retry_after 取开关缓存 TTL：最迟到那时本 isolate 会重新读库，管理员若已恢复就能进来
        data: { feature, retry_after: 30 }
      },
      503,
      { 'Retry-After': '30' }
    );
  }

  // ---- 教务授权检查（放在配置检查之后：环境没配好时先报配置，不要误报成「没授权」）----
  // 用户没勾「使用本软件使用你的身份登录教务系统」就不碰教务。这是服务端的最终把关：
  // 前端把入口藏起来只是体验，绕过前端直接打接口同样会被这里挡住。
  //
  // 只拦「会真的出网访问教务」的请求。撤权之后已缓存的课表 / 成绩照旧能读
  // （不带 refresh 的 GET 走私有 Worker 的缓存，不出网），解绑与状态查询也放行 ——
  // 否则撤了权反而连解绑都做不了。
  if (touchesAcademicSystem(request.method, url)) {
    const consent = await new ConsentModel(env.DB).get(user.id);
    if (!consent || Number(consent.academic) !== 1) {
      return jsonResponse(
        error('尚未同意「使用身份登录教务系统」，请到「个人中心 → 用户协议」开启授权', 'ACADEMIC_CONSENT_REQUIRED'),
        403
      );
    }
  }

  const headers = new Headers();
  headers.set('X-Internal-Token', token);
  headers.set('X-User-Id', String(user.id));
  headers.set('X-Student-Id', user.student_id || '');
  const contentType = request.headers.get('Content-Type');
  if (contentType) headers.set('Content-Type', contentType);

  const init = { method: request.method, headers };
  // 先读成文本再转交：绑定两侧的流不能直接对接，而教务这几个接口的 body 都很小。
  // 判一次 request.body 是为了别给本来没有 body 的请求（DELETE 解绑）凭空造一个空串。
  if (request.method !== 'GET' && request.method !== 'HEAD' && request.body) {
    init.body = await request.text();
  }

  let res;
  try {
    // 用原始 URL 即可：私有 Worker 只读 pathname 与 search，主机名不参与路由
    res = await binding.fetch(request.url, init);
  } catch (e) {
    console.error('调用教务服务失败:', e && e.message);
    return jsonResponse(error('教务功能暂时不可用，请稍后重试', 'ACADEMIC_UNAVAILABLE'), 503);
  }

  // 原样透传状态码与响应体（含那套错误码），只补 Content-Type；CORS 由外层统一加
  return new Response(res.body, {
    status: res.status,
    headers: { 'Content-Type': 'application/json' }
  });
}

/**
 * 这个请求会不会真的跟教务系统打交道（决定要不要检查教务授权）。
 *
 * 拦截清单只放「必须拿着用户身份去教务」的那些：
 *   · POST bind / login / mfa/send / mfa/verify —— 绑定与代登录；
 *   · GET timetable / credits / grades 且 refresh 为真 —— 强制重抓才会出网。
 *
 * 其余全部放行，尤其是：
 *   · DELETE bind（解绑）—— 撤权之后还得让人能解绑；
 *   · GET status —— 只读绑定状态与已缓存学期；
 *   · 不带 refresh 的 GET —— 读私有 Worker 的缓存，撤权后缓存仍可看，
 *     只是不再访问教务（这正是「撤回授权」该有的效果）。
 * 用路径与方法精确匹配，避免把 status 之类误伤；refresh 同时认 1 与 true。
 */
function touchesAcademicSystem(method, url) {
  const path = url.pathname;

  if (method === 'POST') {
    return path === PREFIX + 'bind'
      || path === PREFIX + 'bind/preview'
      || path === PREFIX + 'mfa/verify/preview'
      || path === PREFIX + 'login/preview'
      || path === PREFIX + 'login'
      || path === PREFIX + 'mfa/send'
      || path === PREFIX + 'mfa/verify';
  }

  if (method === 'GET') {
    const cacheable = path === PREFIX + 'timetable'
      || path === PREFIX + 'credits'
      || path === PREFIX + 'grades';
    if (!cacheable) return false;
    const refresh = url.searchParams.get('refresh');
    return refresh === '1' || refresh === 'true';
  }

  return false;
}
