"""Rule parity for the schema-validate MCP server (mcp-servers/schema-validate/server.py).

The toolkit has three JSON-LD validators: scripts/schema-check.js,
scripts/schema-quick.py and this MCP server. They must agree, or the same page
passes in one tool and fails in another.

The server imports `mcp` and `httpx`. Without them these tests skip (the plain
unittest CI job). The mcp-smoke CI job installs them and sets REQUIRE_MCP=1,
which turns a skip into a failure there, so the checks cannot pass by not running.
"""

import importlib.util
import json
import os
import pathlib
import unittest

REPO_ROOT = pathlib.Path(__file__).resolve().parent.parent
SERVER_PATH = REPO_ROOT / "mcp-servers" / "schema-validate" / "server.py"


def _load_server():
    try:
        spec = importlib.util.spec_from_file_location("schema_validate_server", SERVER_PATH)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        return mod, None
    except ImportError as exc:  # mcp / httpx not installed
        return None, exc


server, IMPORT_ERROR = _load_server()
if server is None and os.environ.get("REQUIRE_MCP") == "1":
    raise RuntimeError(f"REQUIRE_MCP=1 but schema-validate server failed to import: {IMPORT_ERROR}")


@unittest.skipIf(server is None, f"schema-validate deps not installed: {IMPORT_ERROR}")
class TestSchemaValidateParity(unittest.TestCase):
    def test_article_without_headline_is_still_eligible(self):
        # Google's Article docs list no required properties; headline is recommended.
        res = server._check_required_fields_impl({"@type": "Article", "name": "x"})
        self.assertEqual(res["required_missing"], [])
        self.assertIn("headline", res["recommended_missing"])
        self.assertTrue(res["rich_result_eligible"])

    def test_blogposting_and_newsarticle_use_the_article_rules(self):
        for t in ("BlogPosting", "NewsArticle"):
            res = server._check_required_fields_impl({"@type": t, "headline": "x"})
            self.assertNotIn("note", res, f"{t} has no rule mapping")
            self.assertEqual(res["type"], t)
            self.assertIn("headline", res["recommended_present"])


@unittest.skipIf(server is None, f"schema-validate deps not installed: {IMPORT_ERROR}")
class TestValidateJsonLdParity(unittest.TestCase):
    """Same inputs, same verdicts as scripts/schema-check.js and schema-quick.py."""

    def v(self, doc):
        return server._validate_jsonld_impl(json.dumps(doc))

    def test_graph_wrapped_article_is_validated(self):
        res = self.v({"@context": "https://schema.org", "@graph": [{"@type": "Article", "headline": "x"}]})
        self.assertTrue(res["valid"], res)
        self.assertEqual(res["type"], "Article")
        self.assertTrue(any("author" in w for w in res["warnings"]), res)

    def test_every_type_in_a_type_array_is_checked(self):
        res = self.v({"@context": "https://schema.org", "@type": ["WebPage", "Product"]})
        self.assertFalse(res["valid"], "Product rules were skipped because WebPage came first")

    def test_whitespace_only_value_is_missing(self):
        res = self.v({"@context": "https://schema.org", "@type": "Article", "headline": "   "})
        self.assertTrue(any("headline" in w for w in res["warnings"]), res)

    def test_type_casing_is_an_error(self):
        res = self.v({"@context": "https://schema.org", "@type": "article", "headline": "x"})
        self.assertFalse(res["valid"])
        self.assertTrue(any("casing" in e for e in res["errors"]), res)

    def test_missing_context_is_an_error(self):
        res = self.v({"@type": "Article", "headline": "x"})
        self.assertFalse(res["valid"])


if __name__ == "__main__":
    unittest.main()
