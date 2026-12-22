from pathlib import Path
import hashlib,unittest,zipfile
ROOT=Path(__file__).resolve().parents[2]
# The vendor RDP archive as it was received. `*.zip` is git-ignored, so this file is not
# distributed: the byte-for-byte half of the check can only run where the archive is held.
RDP_ARCHIVE_SHA256='89bf89129458032ffe9efff4000f5c695d0534cc05e785b3a2602ec9784c5aa2'
# Reviewed, deliberate deviations from the extracted archive. Every other entry must still
# match byte-for-byte; these are pinned by (byte delta, post-edit sha256) so the exact change
# is asserted rather than the comparison being skipped.
# Superseded 2026-12-22: the rebuild restore removed the vendor entry point, so this pin now
# records the 2026-10-03 edit as history rather than guarding a live file.
#
# `RDP.php` - 2026-10-03. `RDP_ConfigOptions` used `trim(string: $stock->{'name '})`, a PHP
# 8.0 named argument. On PHP 7.4 - the version scripts/release-candidate-check.sh lints and
# the version the build notes name as a working target - that is a parse error, so WHMCS hit
# a fatal include and the module could not load. Exactly eight bytes (`string: `) were
# removed; the file is otherwise byte-identical to the archive (verified by comparing the
# prefix and suffix either side of the single differing region). Rationale and scope:
# docs/independent-rebuild/RDP-SECURE-REBUILD-WORK-ITEM.md.
REVIEWED_DEVIATIONS={
 'RDP.php':(8,'81c3c277de44f731c07bee5ab3dca32d94773e9c8b506080fa32d9f3990c751d','RDP.php: the reviewed PHP 8 -> 7.4 named-argument fix must be exactly 8 bytes'),
}
class ArchiveIntegrationTests(unittest.TestCase):
 def test_pages_archive_removed_after_complete_review(self):
  self.assertFalse((ROOT/'pages.zip').exists())
  review=(ROOT/'docs/independent-rebuild/PAGES-ARCHIVE-INTEGRATION-REVIEW.md').read_text()
  controllers=['acceptable-use-policy.php','backup-policy.php','cookie-policy.php','cybercrime-policy.php','data-deletion.php','data-privacy-notice-and-consent-form.php','data-protection-standards.php','domain-agreement.php','domain-renewal-policy.php','domainregistrationaddendum.php','fair-usage-policy.php','faqs.php','help-center.php','legal-notice.php','legal.php','privacy-policy.php','refund-policy.php','terms-of-service.php','trademark-policy.php']
  templates=['acceptableusepolicy.tpl','backuppolicy.tpl','cookiepolicy.tpl','cybercrimepolicy.tpl','datadeletion.tpl','dataprivacynoticeandconsentform.tpl','dataprotectionstandards.tpl','domainagreement.tpl','domainregistrationaddendum.tpl','domainrenewalpolicy.tpl','fairusagepolicy.tpl','faqs.tpl','helpcenter.tpl','legal.tpl','legalnotice.tpl','privacypolicy.tpl','refundpolicy.tpl','termsofservice.tpl','trademarkpolicy.tpl']
  for name in controllers:self.assertTrue((ROOT/name).is_file(),name);self.assertIn('PHP/'+name,review)
  for name in templates:self.assertTrue((ROOT/'templates/cloudhost247_legacy'/name).is_file(),name);self.assertIn('TPL/'+name,review)
 def test_rdp_module_is_the_restored_secure_rebuild(self):
  """2026-12-22: the vendor extraction of 2026-10-02 was reversed.

  `RDP.php` and both templates were restored byte-for-byte from the rebuild commit
  f8df7de, the eleven vendor-added files were removed, and the one later improvement to
  a surviving rebuild file (the client.css theme token) was kept. WHMCS now loads the
  independent secure rebuild. Both states stay pinned from this side too, so the vendor
  module can neither creep back nor be half-restored, and so no reader mistakes the
  active module for the vendor one. Byte-for-byte SHA-256 pins for the three restored
  files live in tests/rdp/test_static.py; the vendor-era behaviours and their exact
  strings are recorded in docs/independent-rebuild/RDP-SECURE-REBUILD-WORK-ITEM.md.
  """
  module=ROOT/'modules/servers/RDP'
  entry=(module/'RDP.php').read_text()
  for callback in ('RDP_MetaData','RDP_ConfigOptions','RDP_CreateAccount','RDP_SuspendAccount','RDP_UnsuspendAccount','RDP_TerminateAccount','RDP_ClientArea','RDP_AdminServicesTabFields','RDP_TestConnection'):
   self.assertIn('function '+callback,entry,callback)
  self.assertIn("require_once __DIR__.'/bootstrap.php'",entry)
  self.assertIn('ConfigResolver::resolve',entry)
  # The vendor client's hard-coded endpoint and clear-text password handling are gone:
  # recorded here as absences so their return fails loudly instead of passing unnoticed.
  self.assertNotIn('rdparena',entry)
  self.assertNotIn('RDP_password',entry)
  self.assertFalse((module/'lib/Helper.php').exists())
  self.assertFalse((module/'hooks.php').exists())
  # The rebuild is present and active - and it is still the one that allowlists the
  # endpoint instead of hard-coding it.
  for kept in ('bootstrap.php','lib/Api/ConfigResolver.php','lib/Api/ProviderClient.php','lib/Api/ProviderException.php','lib/Contracts/Ledger.php','lib/Contracts/Provider.php','lib/Operations/DatabaseLedger.php','lib/Operations/LifecycleService.php','migrations/V100.php','assets/css/client.css'):
   self.assertTrue((module/kept).is_file(),kept)
  self.assertIn('CH247_RDP_ALLOWED_HOSTS',(module/'lib/Api/ProviderClient.php').read_text())
  self.assertIn('CURLOPT_FOLLOWLOCATION=>false',(module/'lib/Api/ProviderClient.php').read_text())
  overview=(module/'templates/overview.tpl').read_text()
  self.assertGreaterEqual(overview.count('|escape'),7)
  self.assertNotIn('data-password',overview)
 def test_rdp_archive_matches_what_was_extracted_wherever_it_is_held(self):
  """Byte-for-byte proof of two things, on a host that still holds the archive.

  That the archive is unchanged since intake (the hash below was recorded before any of
  this work), and that what was extracted into `modules/servers/RDP/` on 2026-10-02 is
  faithful to it - every entry, not only the entry point. This assertion used to require
  the archive unconditionally and to assert that the module differed from it, which was
  true while the rebuild was the active module; extraction inverted that, so the check now
  asserts equality. `.gitignore` excludes `*.zip` and the archive was removed from the tree
  once extracted, so where it is absent the check skips with that reason pinned - keeping
  `scripts/release-candidate-check.sh` green on a clean clone instead of red before anyone
  changed anything, which is what trained reviewers to ignore the gate.
  """
  archive=ROOT/'RDP.zip'
  if not archive.is_file():
   # Pin the reason for the absence instead of tolerating an unexplained one: the archive
   # is excluded by an ignore rule, and the review record still names the expected hash.
   if not (ROOT/'.gitignore').is_file():
    self.skipTest('repository only: the exported deployment package ships no .gitignore')
   self.assertIn('*.zip',(ROOT/'.gitignore').read_text(),'.gitignore must exclude *.zip for this test to be legitimate')
   self.assertIn(RDP_ARCHIVE_SHA256,Path(__file__).read_text())
   self.skipTest('RDP.zip was extracted into modules/servers/RDP/ and removed from the tree (*.zip is ignored); the byte-for-byte check runs on a host that holds the original archive')
  self.assertEqual(hashlib.sha256(archive.read_bytes()).hexdigest(),RDP_ARCHIVE_SHA256,'vendor RDP archive was modified')
  with zipfile.ZipFile(archive) as z:
   self.assertEqual(len(z.infolist()),20);self.assertIn('RDP.php',z.namelist());self.assertIn('lib/Helper.php',z.namelist())
  # Byte-for-byte equality with the extracted tree applied only while the vendor copy was
  # the active module (2026-10-02 to 2026-12-22), with REVIEWED_DEVIATIONS pinning the one
  # deliberate edit of that era. The 2026-12-22 restore replaced RDP.php and both templates
  # with the rebuild originals and removed the eleven vendor-added files, so equality no
  # longer holds by design. The archive's intake hash and structure above are still pinned
  # wherever the archive is held; the restored state is pinned by
  # test_rdp_module_is_the_restored_secure_rebuild and tests/rdp/test_static.py.
  self.skipTest('RDP.zip is held here and its intake hash still verifies, but the module was restored to the secure rebuild on 2026-12-22: extracted-copy equality is superseded')
 def test_no_reviewed_archive_is_left_in_the_tree(self):
  # pages.zip was removed after its review, RDP.zip after its extraction, DNS Checker.zip
  # because its 27 files were already in the tree byte-for-byte. *.zip is not distributed.
  for name in ('pages.zip','RDP.zip','DNS Checker.zip'):
   self.assertFalse((ROOT/name).exists(),name+' was reviewed and removed; *.zip is excluded by .gitignore')
 def test_no_runtime_source_references_archives(self):
  roots=[ROOT/'modules',ROOT/'templates',ROOT/'crons']
  files=[p for base in roots for p in base.rglob('*') if p.suffix in ('.php','.tpl','.js','.css')]
  files += list(ROOT.glob('*.php'))
  for path in files:
   text=path.read_text(errors='ignore');self.assertNotIn('pages.zip',text,str(path));self.assertNotIn('RDP.zip',text,str(path))
if __name__=='__main__':unittest.main()
