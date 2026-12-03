#!/usr/bin/env python3
"""构建 1.4.12 -> 1.4.13 Windows / UOS 增量升级包。

以旧增量包内的文件清单为基线，只取当前源码中「新增或内容有变化」的文件；
UOS 包附带一键升级脚本，并对 .sh 设置 0755、其余文件 0644。
不触碰 data/、数据库、node_modules 与真实业务数据。
"""
from pathlib import Path
import hashlib
import zipfile

ROOT = Path(__file__).resolve().parents[1]
DIST = ROOT / "packaging" / "dist"
OLD_WIN = DIST / "house-land-system-upgrade-1.4.10-to-1.4.12.zip"
OLD_UOS = DIST / "house-land-system-uos-upgrade-1.4.10-to-1.4.12-oneclick.zip"
NEW_WIN = DIST / "house-land-system-upgrade-1.4.12-to-1.4.13.zip"
NEW_WIN_ONEClick = DIST / "house-land-system-upgrade-1.4.12-to-1.4.13-oneclick.zip"
NEW_UOS = DIST / "house-land-system-uos-upgrade-1.4.12-to-1.4.13-oneclick.zip"
UOS_UPGRADE = ROOT / "packaging" / "upgrade" / "uos"
WIN_UPGRADE = ROOT / "packaging" / "upgrade" / "win"

SKIP_PARTS = {"node_modules", "__pycache__", ".git", "data", "packaging"}
SKIP_SUFFIX = (".pyc", ".log", ".orig", ".rej")
# 1.4.12 之后真正新增、目标机可能没有的文件；其余未在旧包中出现的一律不带，
# 避免把 node.exe、server.js.bak、几十个测试脚本塞进增量包。
ALLOW_NEW = {
    "server/lib/approval.js",
    "server/lib/quality.js",
    "web/src/07b-approval.js",
    "tools/approval-test.js",
    "tools/report-group-params-test.js",
    "tools/backup-images-option-test.js",
    "tools/backup-user-unit-test.js",
    "docs/数据库字段与导入模板列名对照表.xlsx",
}
ALWAYS_SKIP = {
    "server/node.exe", "server/server.js.bak", "web/login-bg.jpg", "web/shell.html",
}


def skipped(name: str, uos: bool) -> bool:
    parts = Path(name).parts
    if any(p in SKIP_PARTS for p in parts):
        return True
    if name.endswith(SKIP_SUFFIX) or name.startswith("._") or "/.DS_Store" in name:
        return True
    if uos and name.lower().endswith(".bat"):
        return True
    if name in ALWAYS_SKIP or name == "web/index.build.tmp":
        return True
    return False


def source_files(uos: bool):
    """当前源码里应当进入增量包的文件（相对路径 -> 字节）"""
    roots = [ROOT / "server", ROOT / "web", ROOT / "tools",
             ROOT / "docs" / "数据库字段与导入模板列名对照表.xlsx"]
    if not uos:
        roots += [ROOT / "start.bat", ROOT / "stop.bat", ROOT / "启动系统.bat",
                  ROOT / "重启系统.bat", ROOT / "停止系统.bat"]
    out = {}
    for base in roots:
        if not base.exists():
            continue
        paths = [base] if base.is_file() else [p for p in base.rglob("*") if p.is_file()]
        for p in paths:
            name = p.relative_to(ROOT).as_posix()
            if skipped(name, uos):
                continue
            out[name] = p.read_bytes()
    return out


def changed_against(old_zip: Path, uos: bool):
    with zipfile.ZipFile(old_zip) as z:
        old = {i.filename: z.read(i.filename) for i in z.infolist() if not i.is_dir()}
    cur = source_files(uos)
    # 只保留「旧包里有且内容变了」或「明确列进 ALLOW_NEW 的新文件」；
    # 升级说明 / 升级脚本单独生成。
    picked = {k: v for k, v in cur.items()
              if (k in old or k in ALLOW_NEW) and old.get(k) != v}
    return picked, old


def notes_win_oneclick() -> str:
    return notes(False).split("【覆盖升级】")[0] + """【一键升级】
  1. 把本压缩包解压到系统安装目录（即含 启动系统.bat / server / web 的目录）。
     升级文件放在 upgrade-files 子目录，解压时不会直接覆盖现有程序。
  2. 双击运行「一键升级.bat」；脚本会依次询问：
     · 安装目录（解压到安装目录时自动识别，也可把安装文件夹拖到脚本上）；
     · 是否备份 data 目录（输入 Y 备份到 data-backup-时间戳，直接回车跳过）。
  3. 确认后脚本自动停止服务、覆盖程序文件并重新启动。
  4. 升级完成后在浏览器按 Ctrl+F5 强制刷新。

【注意】
  · 本包只覆盖 server/ web/ tools/ 程序文件，不改动 data/、dbconfig.json、图片、
    离线瓦片与数据库内容；数据库 root 密码保持原样。
  · 若安装目录不在默认位置，运行脚本时直接把安装文件夹拖到窗口即可。
  · 审批所需的两张表由服务启动时自动建立，升级后无需手工执行 SQL。
"""


def notes(uos: bool) -> str:
    common = """房产土地信息系统 1.4.12 → 1.4.13 增量升级包
========================================================

【适用范围】
  已部署 1.4.12（或由 1.4.10 增量包升级到 1.4.12）的电脑。
  本包只包含 1.4.12 之后发生变化或新增的程序文件。

【本次更新】
  1. 数据质量检测：按 14 条规则扫描当前可见范围，问题资产双击可直接进入编辑并在保存后重检。
  2. 资产变更审批：下级单位删除资产、修改「当前使用状态/资产分类/资产用途/是否有产权」
     须上传要件并提交审批；台账中待审批资产紫色高亮置顶；数据看板新增「数据变化」卡片，
     上级单位管理员/系统管理员可查看资料并同意或拒绝（拒绝理由下级单位可见）。
  3. Excel 导入：新增进度条与冲突探测；导入模板与字段说明同步更新。
  4. 备份恢复：修复图片未完整备份与「图片总大小超过备份上限」问题，恢复改为磁盘流式读取。
  5. 房龄改按「取得日期」自动计算；新增「详细使用状态」；报告权属分类按自有口径统计。
  6. 修复审批弹窗中「变更说明」「审批意见」输入框无法显示的问题。
  7. 修复分析报告在区域组/自定义组下「内设机构和事业单位」「派出机构」
     「编制干部职工」「现有干部职工」未按系统设置-分析报告参数中相应单位汇总的问题。
  8. 数据备份与恢复新增「备份内容」选项：可选含房产图片（元信息+图片文件）
     或不含房产图片（仅业务数据，恢复时不改动本机现有图片）。
  9. 修复单位管理员备份后恢复时，因用户表 unit 字段为简称/旧名而被误判「数据越界、
     整包拒绝」的问题（恢复校验与备份筛选统一按 unit_id 判定）。
  10. 修复备份混入系统管理员账号导致单位管理员无法恢复的问题：非整库备份不再导出
      admin 账号；旧备份含 admin 时不再整包拒绝，恢复时自动跳过（防提权）。
  11. 修复选了备份文件但未点「开始恢复」时，再次选择文件被「已有恢复任务正在进行」
     卡住、只能重启系统的问题（未开始的会话自动作废，切换文件时主动取消旧会话）。

【重要】
  · 审批所需的两张表（change_requests / change_request_files）由服务启动时自动幂等建立，
    升级后只需重启服务，不需要手工执行 SQL、也不需要重新初始化数据库。
  · 本包只覆盖 server/ web/ tools/ 程序文件，绝不改动 data/、dbconfig.json、图片、
    离线瓦片与数据库内容；数据库 root 密码保持原样（1Hmzj）。
  · 升级完成后务必 Ctrl+F5 强制刷新浏览器缓存。
"""
    if uos:
        return common + """
【一键升级】
  mkdir -p /tmp/hl-upgrade
  unzip -o house-land-system-uos-upgrade-1.4.12-to-1.4.13-oneclick.zip -d /tmp/hl-upgrade
  cd /tmp/hl-upgrade && sudo ./upgrade.sh
  脚本会先询问是否备份（完整/仅 data/不备份），再停服务、覆盖程序、修正权限并重启。
  升级脚本与诊断脚本已随包附带；新增 .js/.html 全局可读，避免 hlsapp 运行时 EACCES。
"""
    return common + """
【覆盖升级】
  解压本 zip 后，用资源管理器把 server/ web/ tools/ 直接覆盖到安装目录；
  不要用 PowerShell Expand-Archive -Force（会删掉同名文件而不写入）。
  覆盖后重启系统托盘/服务，并 Ctrl+F5 刷新浏览器。
"""


def write_zip(path: Path, files: dict, uos: bool):
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as z:
        def put(name, data, mode=0o644):
            zi = zipfile.ZipInfo(name)
            zi.compress_type = zipfile.ZIP_DEFLATED
            if uos:
                zi.create_system = 3
                zi.external_attr = (mode & 0xFFFF) << 16
            else:
                zi.create_system = 0
                zi.external_attr = (mode & 0xFFFF) << 16
            z.writestr(zi, data)
        for name in sorted(files):
            mode = 0o755 if uos and name.endswith(".sh") else 0o644
            put(name, files[name], mode)
    sha = hashlib.sha256(path.read_bytes()).hexdigest()
    print(f"{path.name}: {len(files)} 项 / {path.stat().st_size:,} 字节 / sha256 {sha}")


def build(target: str):
    uos = target == "uos"
    oneclick = target == "win-oneclick"
    old_zip, new_zip = (OLD_UOS, NEW_UOS) if uos else (OLD_WIN, NEW_WIN_ONEClick if oneclick else NEW_WIN)
    files, old = changed_against(old_zip, False)
    added = sorted(k for k in files if k not in old)
    changed = sorted(k for k in files if k in old)
    print(f"[{target}] 新增 {len(added)} 项，修改 {len(changed)} 项")
    for k in added:
        print("  + " + k)
    if oneclick:
        # 增量文件放进子目录，解压时不会直接覆盖正在运行的程序
        files = {"upgrade-files/" + k: v for k, v in files.items()}
        files["一键升级.bat"] = (WIN_UPGRADE / "一键升级.bat").read_bytes()
        files["升级说明.txt"] = notes_win_oneclick().encode("utf-8")
    else:
        files["升级说明.txt"] = notes(uos).encode("utf-8")
    if uos:
        for n in ("upgrade.sh", "diagnose.sh"):
            files[n] = (UOS_UPGRADE / n).read_bytes()
    write_zip(new_zip, files, uos)


if __name__ == "__main__":
    # 可只出其中一种包：python packaging/build-incremental.py win
    import sys
    targets = [a for a in sys.argv[1:] if a in ("win", "win-oneclick", "uos")] or ["win", "win-oneclick", "uos"]
    for t in targets:
        build(t)
