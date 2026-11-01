// 验证 /api/geo/district 路由中「江北区/渝北区 → 两江新区」回退逻辑（不依赖真实地图密钥）
// 复制路由里的决策分支，用 mock mapcfg.district 驱动三种场景。
function runWith(mockDistrict, targets) {
  const DISTRICT_FALLBACK = { '江北区': '两江新区', '渝北区': '两江新区' };
  const districts = [];
  for (const t of targets) {
    let r = mockDistrict(t.name, { city: t.city, maxOffset: 500 });
    const fb = DISTRICT_FALLBACK[t.name];
    if (!r.ok && fb) {
      const fr = mockDistrict(fb, { city: t.city, maxOffset: 500 });
      if (fr.ok) r = { ...fr, name: fb };
    }
    if (!r.ok && fb) continue;
    districts.push({
      city: t.city, name: r.name || t.name, ok: !!r.ok,
      msg: r.msg || '', rings: r.rings || [], source: r.source || '',
    });
  }
  return districts;
}

let pass = 0, fail = 0;
function assert(cond, label) { if (cond) { pass++; console.log('  ✓', label); } else { fail++; console.log('  ✗', label); } }

// 场景1：江北区主查询失败，两江新区成功 → 应绘制两江新区边界（ok, name=两江新区, 无报错文案）
console.log('场景1：江北区主失败 + 两江新区成功');
{
  const mock = (nm) => nm === '江北区'
    ? { ok: false, msg: '腾讯位置服务的行政区划数据里，重庆市下没有「江北区」，无法勾绘该区边界（可改用国家权威数据源：在系统设置切换/配置天地图服务端密钥）', rings: [] }
    : { ok: true, msg: '', name: '两江新区', rings: [[{ lng: 1, lat: 2 }]], source: '天地图' };
  const d = runWith(mock, [{ city: '重庆市', name: '江北区' }]);
  assert(d.length === 1, '仍返回 1 条记录');
  assert(d[0].ok === true, 'ok=true');
  assert(d[0].name === '两江新区', 'name=两江新区（绘制两江新区边界）');
  assert(d[0].msg === '', '无报错文案');
  assert(!d[0].msg.includes('腾讯位置服务'), '不再包含「腾讯位置服务…」长提示');
}

// 场景2：江北区 + 两江新区都失败 → 应静默跳过，不返回任何报错记录
console.log('场景2：江北区与主备均失败');
{
  const mock = () => ({ ok: false, msg: '未配置地图服务密钥，无法获取行政区划边界', rings: [] });
  const d = runWith(mock, [{ city: '重庆市', name: '江北区' }]);
  assert(d.length === 0, '记录被静默跳过（0 条）');
}

// 场景3：普通区（如南岸区）失败 → 保留原提示行为（推入 ok=false 记录，前端照常红字提示）
console.log('场景3：普通区（南岸区）失败保留提示');
{
  const mock = () => ({ ok: false, msg: '未配置地图服务密钥，无法获取行政区划边界', rings: [] });
  const d = runWith(mock, [{ city: '重庆市', name: '南岸区' }]);
  assert(d.length === 1, '仍返回 1 条记录');
  assert(d[0].ok === false, 'ok=false');
  assert(d[0].name === '南岸区', 'name=南岸区');
  assert(d[0].msg.length > 0, '保留原提示文案');
}

// 场景4：渝北区同样回退到两江新区
console.log('场景4：渝北区回退到两江新区');
{
  const mock = (nm) => nm === '渝北区'
    ? { ok: false, msg: '腾讯位置服务的行政区划数据里，重庆市下没有「渝北区」…', rings: [] }
    : { ok: true, msg: '', name: '两江新区', rings: [[{ lng: 1, lat: 2 }]], source: '天地图' };
  const d = runWith(mock, [{ city: '重庆市', name: '渝北区' }]);
  assert(d.length === 1 && d[0].ok && d[0].name === '两江新区' && d[0].msg === '', '渝北区 → 两江新区边界');
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
