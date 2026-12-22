from pathlib import Path
import hashlib,re,unittest
ROOT=Path(__file__).resolve().parents[2];BASE=ROOT/'modules/servers/RDP'
DOC=ROOT/'docs/independent-rebuild/RDP-SECURE-REBUILD-WORK-ITEM.md'
RDP_ARCHIVE_SHA256='89bf89129458032ffe9efff4000f5c695d0534cc05e785b3a2602ec9784c5aa2'
# The independent secure rebuild: ten files that survived the 2026-10-02 vendor extraction
# inert, plus the entry point and templates that extraction overwrote. All thirteen are the
# active module since the restore on 2026-12-22.
REBUILD_FILES=('bootstrap.php','lib/Api/ConfigResolver.php','lib/Api/ProviderClient.php','lib/Api/ProviderException.php','lib/Contracts/Ledger.php','lib/Contracts/Provider.php','lib/Operations/DatabaseLedger.php','lib/Operations/LifecycleService.php','migrations/V100.php','assets/css/client.css')
RESTORED_FILES=('RDP.php','templates/error.tpl','templates/overview.tpl')
# Byte-for-byte pins for the restored files (commit f8df7de9eb897410f5b6221e1e893971dd0c03ae,
# fetched from git history on 2026-12-22 - the local clone is shallow, so the restore could
# not use `git checkout f8df7de` directly). If a future edit touches these files, update the
# pin deliberately, never to make a red gate pass quietly.
RESTORED_SHA256={
 'RDP.php':'607878c9e4338787b5e3cc9aefdc48d55aea577bdb7347af56e9a82094443146',
 'templates/error.tpl':'fa893ac4356ad8ba5a240d055a32391a81cc6107f6045471f5c1aaceec280e01',
 'templates/overview.tpl':'48164710d652f8a9b3b86492dd21ba4df115d01aeb6d0e38e1ecf1a1816d2e5a',
}
# The eleven files the vendor archive added on 2026-10-02 and the restore removed. Their
# absence is pinned so the vendor module cannot creep back in as a side effect.
REMOVED_VENDOR_FILES=('hooks.php','lib/Helper.php','lib/index.php','assets/index.php','assets/css/index.php','assets/js/index.php','assets/css/admin-style.css','assets/css/client-style.css','assets/js/admin-script.js','assets/js/client-script.js','assets/images/netlink.webp')
def entry():return (BASE/'RDP.php').read_text()
def module_text():
 return '\n'.join(p.read_text(errors='ignore') for p in BASE.rglob('*') if p.is_file() and p.suffix in ('.php','.tpl','.js','.css'))
class SecureRdpStaticTests(unittest.TestCase):
 """The RDP module path holds the independent secure rebuild (restored 2026-12-22).

 History, so the pins below are not mistaken for accidents: at the owner's direction on
 2026-10-02, `RDP.zip` (the vendor RDP Arena module) was extracted over this path - three
 rebuild files were overwritten, eleven vendor files were added, the rebuild's ten other
 files stayed inert, and a PHP 8 named argument in the vendor entry point was patched for
 PHP 7.4 on 2026-10-03. On 2026-12-22 that extraction was reversed: the overwritten three
 files were restored byte-for-byte from commit f8df7de, the eleven added files were
 deleted, and the one later improvement to a surviving rebuild file (the client.css theme
 token) was kept. This suite now pins the rebuild as the active module and pins the
 vendor module's risks as ABSENT - pinning their absence is not hiding them: the strings
 below are the exact behaviours the work-item doc records against the vendor code.
 `tests/security/test_archive_integration.py` pins the same restored state from the
 archive side. Provider API authorization and live staging verification remain
 outstanding (see the work-item doc), so the module must stay inactive until both pass.
 """
 # ---------------------------------------------------------------- active rebuild module
 def test_the_active_entry_point_is_the_restored_rebuild(self):
  e=entry()
  self.assertIn("require_once __DIR__.'/bootstrap.php'",e)
  self.assertIn('ConfigResolver::resolve',e)
  self.assertIn('new ProviderClient(',e)
  self.assertNotIn('new Helper(',e)
  self.assertNotIn('rdparena',module_text())
  for callback in ('RDP_MetaData','RDP_ConfigOptions','RDP_CreateAccount','RDP_SuspendAccount','RDP_UnsuspendAccount','RDP_TerminateAccount','RDP_ClientArea','RDP_AdminServicesTabFields','RDP_TestConnection'):
   self.assertIn('function '+callback,e,callback)
  # Lifecycle entry points delegate to the ledger-backed service; none is a `return true` no-op.
  for operation in ('create','suspend','unsuspend','terminate'):
   self.assertIn("rdp_lifecycle_result('"+operation+"'",e,operation)
  for name in REBUILD_FILES+RESTORED_FILES:self.assertTrue((BASE/name).is_file(),name)
  for name in REMOVED_VENDOR_FILES:self.assertFalse((BASE/name).exists(),name+' was removed by the 2026-12-22 restore and must not return')
 def test_restored_files_are_byte_for_byte_the_rebuild_originals(self):
  for name,expected in RESTORED_SHA256.items():
   # Normalize CRLF to LF before hashing: the pin is on content, and a checkout that
   # converts line endings (core.autocrlf) must not fail a byte-identical restore.
   actual=hashlib.sha256((BASE/name).read_bytes().replace(b'\r\n',b'\n')).hexdigest()
   self.assertEqual(expected,actual,name+' differs from the f8df7de rebuild original; if this edit is deliberate, re-pin with the reason recorded')
 def test_vendor_risks_are_absent_not_merely_unpinned(self):
  text=module_text()
  # credentials: the vendor module base64-serialized the RDP password into email customvars,
  # emailed it in clear text through a template it inserted itself, rendered it unescaped in
  # a data-password attribute, and wrote it into tblhosting with a direct Capsule update.
  for needle in ('RDP_password','Welcome RDP Credentials Email','base64_encode(serialize(','data-password=','{$encodedPassword}'):
   self.assertNotIn(needle,text,needle)
  self.assertIsNone(re.search(r"Capsule::table\(['\"]tbl",text),'no module file may write a WHMCS core table directly')
  # transport: the vendor client hard-coded one endpoint, followed redirects, set no TLS
  # verification option, capped nothing, and timed out at 10000s. The rebuild allowlists the
  # host and verifies (pinned in test_rebuild_transport_security_boundaries).
  self.assertNotIn('CURLOPT_FOLLOWLOCATION, 1',text)
  self.assertNotIn('CURLOPT_TIMEOUT, 10000',text)
  # client templates: every interpolated value is escaped, nothing is nofiltered.
  for name in ('templates/overview.tpl','templates/error.tpl'):
   t=(BASE/name).read_text()
   self.assertNotIn('nofilter',t,name)
   self.assertGreaterEqual(t.count('|escape'),1,name)
 def test_no_php8_only_named_arguments_anywhere_in_the_module(self):
  # The vendor entry point's `trim(string: ...)` was a parse error on PHP 7.4 (patched
  # 2026-10-03 while the vendor copy was active). The restored rebuild must not reintroduce
  # PHP 8-only named-argument syntax anywhere, so the module loads on the 7.4 target the
  # release gate lints. The historical patch record stays in the work-item doc.
  for path in BASE.rglob('*.php'):
   named=re.findall(r"\b\w+\(\s*[A-Za-z_]\w*\s*:(?!:)",path.read_text())
   self.assertEqual([],named,str(path))
  self.assertNotIn("trim($stock->",entry())
  doc=DOC.read_text()
  self.assertIn('PATCHED 2026-10-03',doc,'the historical vendor patch record must stay in the doc')
  self.assertIn('RESTORED 2026-12-22',doc,'the restore must stay recorded in the doc')
 def test_the_archive_was_extracted_and_removed(self):
  self.assertFalse((ROOT/'RDP.zip').exists())
  if not (ROOT/'.gitignore').is_file():
   self.skipTest('repository only: the exported deployment package ships no .gitignore')
  self.assertIn('*.zip',(ROOT/'.gitignore').read_text())
  self.assertIn(RDP_ARCHIVE_SHA256,DOC.read_text(),'the archive hash must stay written down after the archive is gone')
  # byte-for-byte fidelity against the archive itself is checked wherever the archive is
  # still held: tests/security/test_archive_integration.py
 # ------------------------------------------------------------------- rebuild guarantees
 def test_rebuild_files_are_present_and_active(self):
  for name in REBUILD_FILES:self.assertTrue((BASE/name).is_file(),name)
  self.assertIn('IntegrationManager::optionalCredentials',(BASE/'lib/Api/ConfigResolver.php').read_text())
  # active, not inert: the entry point loads the bootstrap that wires these files.
  self.assertIn("require_once __DIR__.'/bootstrap.php'",entry())
 def test_rebuild_transport_security_boundaries(self):
  s=(BASE/'lib/Api/ProviderClient.php').read_text();self.assertIn("$parts['scheme']??''",s);self.assertIn('CH247_RDP_ALLOWED_HOSTS',s);self.assertIn('CURLOPT_FOLLOWLOCATION=>false',s);self.assertIn('CURLOPT_CONNECTTIMEOUT=>5',s);self.assertIn('CURLOPT_TIMEOUT=>20',s);self.assertIn('CURLOPT_SSL_VERIFYPEER=>true',s);self.assertIn('CURLOPT_SSL_VERIFYHOST=>2',s);self.assertIn('1048576',s)
 def test_rebuild_mutations_use_idempotency_and_reconciliation(self):
  s=(BASE/'lib/Operations/LifecycleService.php').read_text();self.assertIn("hash('sha256'",s);self.assertIn('reconciliation_required',s);self.assertIn('intervention_required',s);self.assertNotIn('sleep(',s)
 def test_rebuild_ledger_never_has_secret_columns(self):
  s=(BASE/'migrations/V100.php').read_text().lower();self.assertNotRegex(s,r"string\('(password|token|secret|credential)");self.assertIn('idempotency_key',s);self.assertIn('provider_operation_id',s)
 def test_rebuild_never_writes_a_whmcs_core_table(self):
  for name in REBUILD_FILES+RESTORED_FILES:
   if name.endswith('.php'):
    self.assertIsNone(re.search(r"Capsule::table\(['\"]tbl",(BASE/name).read_text()),name)
 def test_client_ownership_and_template_escaping(self):
  s=entry();self.assertIn("$_SESSION['uid']",s);self.assertIn("$uid!==(int)$p['userid']",s);self.assertIn("$b->client_id!==$uid",s)
  t=(BASE/'templates/overview.tpl').read_text();self.assertGreaterEqual(t.count('|escape'),7);self.assertNotIn('nofilter',t)
if __name__=='__main__':unittest.main()
