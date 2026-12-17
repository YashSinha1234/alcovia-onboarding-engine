// First-boot seed: CROs and default question tree. Idempotent.
import { q } from './db.js';
import { getSetting, setSetting } from './config.js';
import { DEFAULT_TREE } from './engine/tree.js';

export function seed() {
  if (!q.get('SELECT 1 FROM cros LIMIT 1')) {
    q.run("INSERT INTO cros(name,phone,email,is_lead) VALUES('Riya (CRO)','+919800000001','riya@alcovia.example',0)");
    q.run("INSERT INTO cros(name,phone,email,is_lead) VALUES('Arjun (CRO)','+919800000002','arjun@alcovia.example',0)");
    q.run("INSERT INTO cros(name,phone,email,is_lead) VALUES('Meera (CRO Lead)','+919800000003','meera@alcovia.example',1)");
  }
  if (getSetting('question_tree') === undefined) setSetting('question_tree', DEFAULT_TREE, 'seed');
}
