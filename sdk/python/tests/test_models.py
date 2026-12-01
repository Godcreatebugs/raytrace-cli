"""RayTrace's managed models in the Python SDK (plan v2 Step 5): the model list, model
fields on create and branch, a sandbox's models and usage, and the spend summary."""
import json
import unittest

from raytrace_sdk import UNSET, RayTrace

SID = 'rtp-' + 'a' * 32
CHILD = 'rtp-' + 'b' * 32
VIEW = {'model_billing_mode': 'managed', 'default_model': 'claude-sonnet', 'model_policy': 'pinned',
        'max_model_spend_usd': 25.0, 'model_spent_usd': 1.25, 'model_blocked_reason': None}


class Recorder:
    def __init__(self):
        self.seen = []

    def __call__(self, method, url, headers, body):
        parsed = json.loads(body) if isinstance(body, (bytes, str)) and headers.get('Content-Type') == 'application/json' else body
        self.seen.append((method, url.split('api.example.test', 1)[1], headers, parsed))
        path = url.split('api.example.test', 1)[1]
        if path == '/v1/models':
            return 200, {'models': [{'id': 'claude-sonnet', 'protocols': ['anthropic', 'openai_chat']}], 'fee_note': 'x'}
        if method == 'POST' and path == '/v1/sandboxes':
            return 201, {'id': SID, 'name': 'app', 'size': 'small', 'status': 'running', **VIEW}
        if method == 'POST' and path == f'/v1/sandboxes/{SID}/branch':
            return 201, {'id': CHILD, 'name': 'child', 'status': 'running', 'parent_sandbox_id': SID}
        if path == f'/v1/sandboxes/{SID}/model':
            return 200, {'id': SID, **VIEW, **({'note': 'Applies to new shells.'} if method == 'PATCH' else {})}
        if path == f'/v1/sandboxes/{SID}/model-token/rotate':
            return 200, {'id': SID, 'rotated_at': 1.0}
        if path.startswith(f'/v1/sandboxes/{SID}/usage'):
            return 200, {'id': SID, 'total_usd': 1.65, 'calls': {'req_rt1': {'usd': 0.01}}} if '?' in path else {'id': SID, 'total_usd': 1.65}
        if path.startswith('/v1/usage'):
            return 200, {'total_usd': 12.5, 'scope': 'me' if 'scope=me' in path else 'team'}
        return 404, {'error': f'unexpected {method} {path}'}

    def last(self, method=None):
        return [s for s in self.seen if method is None or s[0] == method][-1]


class ModelsTests(unittest.TestCase):
    def setUp(self):
        self.t = Recorder()
        self.rt = RayTrace(api_key='rtk_test', base_url='https://api.example.test', transport=self.t)

    def test_the_model_list(self):
        self.assertEqual([m['id'] for m in self.rt.models.list()], ['claude-sonnet'])
        self.assertEqual(self.rt.models.list()[0]['protocols'], ['anthropic', 'openai_chat'])

    def test_create_with_a_model_sends_the_upload_headers(self):
        sb = self.rt.sandboxes.create(files={'a.py': 'x'}, model='qwen3-coder', model_policy='catalog', max_model_spend_usd=10)
        headers = self.t.last('POST')[2]
        self.assertEqual((headers['X-RayTrace-Model'], headers['X-RayTrace-Model-Policy'], headers['X-RayTrace-Max-Model-Spend']),
                         ('qwen3-coder', 'catalog', '10'))
        self.assertEqual(sb.info['model_billing_mode'], 'managed')
        self.rt.sandboxes.create(files={'a.py': 'x'}, model='claude-sonnet', max_model_spend_usd=None)
        self.assertEqual(self.t.last('POST')[2]['X-RayTrace-Max-Model-Spend'], 'none')

    def test_custom_catalog_ids_pass_as_hosts_accept_them(self):
        self.rt.sandboxes.create(files={'a.py': 'x'}, model='acme/Coder_v2:fast')
        self.assertEqual(self.t.last('POST')[2]['X-RayTrace-Model'], 'acme/Coder_v2:fast')

    def test_create_without_a_model_sends_nothing_about_models(self):
        self.rt.sandboxes.create(files={'a.py': 'x'})
        self.assertFalse([k for k in self.t.last('POST')[2] if 'Model' in k])

    def test_create_with_a_master_puts_the_model_in_the_metadata(self):
        self.rt.sandboxes.create(master='py-ml', model='claude-sonnet', max_model_spend_usd=None)
        body = self.t.last('POST')[3]
        self.assertEqual((body['model'], body['max_model_spend_usd']), ('claude-sonnet', None))
        self.rt.sandboxes.create(master='py-ml', files={'a.py': 'x'}, model='claude-sonnet')
        self.assertIn(b'"model": "claude-sonnet"', self.t.last('POST')[3])

    def test_create_refuses_bad_model_fields_before_any_request(self):
        for kwargs in ({'model': 'Claude Sonnet'}, {'model': 'x' * 101}, {'model': 'claude-sonnet', 'model_policy': 'cheapest'},
                       {'model': 'claude-sonnet', 'max_model_spend_usd': float('nan')},
                       {'model': 'claude-sonnet', 'max_model_spend_usd': float('inf')},
                       {'model': 'claude-sonnet', 'max_model_spend_usd': 0}, {'model': 'claude-sonnet', 'max_model_spend_usd': True},
                       {'max_model_spend_usd': 5}, {'model_policy': 'pinned'}):
            with self.subTest(kwargs), self.assertRaises(ValueError):
                self.rt.sandboxes.create(files={'a.py': 'x'}, **kwargs)
        self.assertEqual(self.t.seen, [])

    def test_branch_keeps_the_parent_model_unless_told_otherwise(self):
        self.rt.sandboxes.branch(SID)
        self.assertNotIn('model', self.t.last('POST')[3])
        self.rt.sandboxes.branch(SID, model='qwen3-coder', max_model_spend_usd=5)
        self.assertEqual({k: self.t.last('POST')[3][k] for k in ('model', 'max_model_spend_usd')},
                         {'model': 'qwen3-coder', 'max_model_spend_usd': 5})
        parent = self.rt.sandboxes.create(files={'a.py': 'x'}, model='claude-sonnet')
        child = parent.branch(model=None, name='byo')
        self.assertEqual(child.id, CHILD)
        self.assertEqual((self.t.last('POST')[3]['model'], self.t.last('POST')[3]['name']), (None, 'byo'))
        with self.assertRaises(ValueError):
            parent.branch(model=None, max_model_spend_usd=5)

    def test_a_sandbox_reads_and_changes_its_models(self):
        sb = self.rt.sandboxes.create(files={'a.py': 'x'})
        self.assertEqual(sb.get_model()['default_model'], 'claude-sonnet')
        self.assertEqual(sb.set_model('qwen3-coder', max_model_spend_usd=None)['note'], 'Applies to new shells.')
        self.assertEqual(self.t.last('PATCH')[3], {'model': 'qwen3-coder', 'max_model_spend_usd': None})
        sb.set_model(max_model_spend_usd=50)
        self.assertEqual(self.t.last('PATCH')[3], {'max_model_spend_usd': 50})
        sb.set_model(None)
        self.assertEqual(self.t.last('PATCH')[3], {'model': None})
        with self.assertRaises(ValueError):
            sb.set_model()
        self.assertEqual(sb.rotate_model_token()['rotated_at'], 1.0)
        self.assertNotIn('note', sb.info)

    def test_sandbox_usage_and_calls_by_request_id(self):
        sb = self.rt.sandboxes.create(files={'a.py': 'x'})
        self.assertEqual(sb.usage()['total_usd'], 1.65)
        self.assertEqual(sb.usage(request_ids=['req_rt1', 'req_rt2'])['calls']['req_rt1']['usd'], 0.01)
        self.assertTrue(self.t.last('GET')[1].endswith('/usage?request_ids=req_rt1,req_rt2'))

    def test_the_spend_summary(self):
        self.assertEqual(self.rt.usage.summary()['scope'], 'team')
        self.assertEqual(self.t.last('GET')[1], '/v1/usage?days=30')
        self.assertEqual(self.rt.usage.summary(days=7, scope='me')['scope'], 'me')
        self.assertEqual(self.t.last('GET')[1], '/v1/usage?days=7&scope=me')
        for bad in ({'days': 0}, {'days': 91}, {'scope': 'all'}):
            with self.subTest(bad), self.assertRaises(ValueError):
                self.rt.usage.summary(**bad)

    def test_unset_reads_as_unset(self):
        self.assertEqual(repr(UNSET), 'UNSET')


if __name__ == '__main__':
    unittest.main()
