import json, unittest
from pathlib import Path
ROOT = Path(__file__).resolve().parents[2]
class ManifestVisuals(unittest.TestCase):
 def test_complete_marks_and_manifest_directory(self):
  apps=json.loads((ROOT/'modules/addons/cloudhost247_theme/resources/applications.json').read_text())['apps']
  self.assertEqual({a['slug'] for a in apps},{p.name for p in (ROOT/'cloudhost247-node/manifests').iterdir() if p.is_dir()})
  for a in apps:
   self.assertTrue(a['versions']);self.assertTrue(a['deployment']);self.assertTrue(a['requirements'])
   source=ROOT/'assets/images/cloudhost247'/a['mark']
   served=ROOT/'cloudhost247-node/frontend/public/media/cloudhost247'/a['mark']
   self.assertEqual(source.read_bytes(),served.read_bytes())
   self.assertIn('neutral CloudHost247',source.read_text())
 def test_preview_serves_selected_encoding(self):
  self.assertIn("'.avif'",(ROOT/'tests/website/preview.py').read_text())
 def test_menu_landing_uses_registry(self):
  self.assertIn('{$menu.url|escape}',(ROOT/'templates/cloudhost247/includes/site-nav.tpl').read_text())


class StorefrontHeroParity(unittest.TestCase):
 def test_custom_storefronts_render_their_own_distinct_artwork_on_both_surfaces(self):
  # The WHMCS (.tpl) surface renders each storefront's distinct SVG from site.json.
  # The React surface was deliberately refreshed on 2026-11-24 (bd5e4ce, see
  # docs/SERVICE-LANDING-VISUAL-REFRESH.md): six storefronts render dedicated
  # per-route scenes via ServiceHeroVisual, and Google Workspace / Microsoft 365
  # render their dedicated brand photography. The guard now pins that intent on
  # both surfaces: every storefront has its own artwork, never a shared hero.
  import hashlib
  pages=json.loads((ROOT/'modules/addons/cloudhost247_theme/resources/site.json').read_text())['pages']
  hero_assets=json.loads((ROOT/'cloudhost247-node/frontend/src/components/marketing/service-hero-assets.json').read_text())
  mapping={'rdp-hosting':'RdpHostingPage','smm-services':'SmmServicesPage','number-services':'NumberServicesPage','google-workspace':'GoogleWorkspacePage','office-365':'Office365Page','digital-products':'DigitalProductsPage','proxy-services':'ProxyServicesPage','smtp-hosting':'SmtpHostingPage'}
  brand_heroes={'google-workspace':'google-productivity-reference','office-365':'team-collaboration'}
  digests=set();react_roots=set()
  for slug,component in mapping.items():
   with self.subTest(slug=slug):
    page=pages[slug+'.php'];key=page['visual']+'.svg'
    self.assertEqual(page['visualFormat'],'svg')
    self.assertFalse(page.get('visual3d'),'SVG-only storefront must not inherit a shared raster hero')
    source=ROOT/'assets/images/cloudhost247'/key
    public=ROOT/'cloudhost247-node/frontend/public/media/cloudhost247'/key
    self.assertEqual(source.read_bytes(),public.read_bytes())
    digests.add(hashlib.sha256(source.read_bytes()).hexdigest())
    self.assertIn('/assets/images/cloudhost247/'+key,(ROOT/'templates/cloudhost247'/(slug+'.tpl')).read_text())
    # React surface: dedicated hero per storefront, files present in library and mirror.
    tsx=(ROOT/'cloudhost247-node/frontend/src/pages'/(component+'.tsx')).read_text()
    if slug in brand_heroes:
     hero=f"/media/brands/{brand_heroes[slug]}.webp"
     self.assertIn(hero,tsx)
     self.assertTrue((ROOT/'cloudhost247-node/frontend/public'/hero.lstrip('/')).is_file(),hero)
     react_roots.add(hero)
    else:
     self.assertIn('ServiceHeroVisual',tsx)
     route='/hosting/rdp' if slug=='rdp-hosting' else '/'+slug
     asset=hero_assets[route];root=asset['root']
     suffix='.svg' if asset['format']=='svg' else '-960.webp'
     for base in ('assets/images/cloudhost247','cloudhost247-node/frontend/public/media/cloudhost247'):
      self.assertTrue((ROOT/base/(root.removeprefix('/media/cloudhost247/')+suffix)).is_file(),base+root+suffix)
     react_roots.add(root)
  self.assertEqual(len(digests),len(mapping),'different filenames must not hide duplicate artwork')
  self.assertEqual(len(react_roots),len(mapping),'the React surface must not share one hero across storefronts')
