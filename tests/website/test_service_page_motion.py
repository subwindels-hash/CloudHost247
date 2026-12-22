"""Service showcases use the shared accessible motion controller on both surfaces."""
import unittest
from pathlib import Path
ROOT = Path(__file__).resolve().parents[2]
PAGES = {
    'rdp-hosting': 'RdpHostingPage', 'smm-services': 'SmmServicesPage',
    'number-services': 'NumberServicesPage', 'google-workspace': 'GoogleWorkspacePage',
    'office-365': 'Office365Page', 'digital-products': 'DigitalProductsPage',
    'proxy-services': 'ProxyServicesPage', 'smtp-hosting': 'SmtpHostingPage',
}
HERO_VISUAL = ROOT / 'cloudhost247-node/frontend/src/components/marketing/ServiceHeroVisual.tsx'

class ServicePageMotionTest(unittest.TestCase):
    def test_illustrations_and_cards_opt_in(self):
        # The .tpl pages inline the tilt opt-ins. The React pages without a shared hero
        # visual (Google Workspace, Microsoft 365) inline them too; the rest render
        # ServiceHeroVisual, which carries the hero tilt (5) and the photo's showcase
        # depth itself — so for those pages the literals are pinned on the component
        # they render, not on the page file. Cards (tilt 3) stay page-level everywhere.
        hero_visual = HERO_VISUAL.read_text()
        for slug, component in PAGES.items():
            tpl = ROOT / 'templates/cloudhost247' / (slug + '.tpl')
            text = tpl.read_text()
            self.assertIn('data-tilt-max="5"', text, str(tpl))
            self.assertIn('data-tilt-max="3"', text, str(tpl))
            self.assertIn('data-showcase-depth', text, str(tpl))

            page = ROOT / 'cloudhost247-node/frontend/src/pages' / (component + '.tsx')
            text = page.read_text()
            hero_text = hero_visual if 'ServiceHeroVisual' in text else ''
            self.assertIn('data-tilt-max="5"', text + hero_text, str(page))
            self.assertIn('data-tilt-max="3"', text, str(page))
            self.assertIn('data-showcase-depth', text + hero_text, str(page))

    def test_shared_motion_is_reduced_for_accessibility(self):
        css = (ROOT / 'shared/site/metals.css').read_text()
        js = (ROOT / 'shared/site/motion.js').read_text()
        self.assertIn('prefers-reduced-motion: reduce', css)
        self.assertIn('[data-showcase-depth] { animation: none !important', css)
        self.assertIn('(hover: hover) and (pointer: fine)', js)
        self.assertIn('window.cancelAnimationFrame(tiltFrame)', js)
        self.assertTrue((ROOT / 'templates/cloudhost247/css/metals.css').read_text().endswith(css))
        self.assertTrue((ROOT / 'templates/cloudhost247/js/motion.js').read_text().endswith(js))

if __name__ == '__main__': unittest.main()
