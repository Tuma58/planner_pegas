import {writeFileSync} from 'node:fs';
import {buildProductIndex} from '../src/product-index.mjs';
const catalog=buildProductIndex();
writeFileSync(new URL('../product-index.json',import.meta.url),JSON.stringify(catalog));
console.log('Индекс Планера',catalog.version,catalog.blocks.length,'фрагментов');
