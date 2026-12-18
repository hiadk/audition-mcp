# Third-party notices

Audition MCP itself has no runtime dependencies. The following applies to its tests.

## types-for-adobe

The test suite reads the list of Audition's menu commands from the community type definitions
[types-for-adobe](https://github.com/docsforadobe/types-for-adobe) (installed as a development dependency,
not copied into this repository). The simulated Audition in `test/mock-dom.js` follows the class and member
names of the same definitions, and its first revision in this repository's history also carried member
descriptions taken from them.

types-for-adobe is distributed under the MIT License:

```
MIT License

Copyright (c) 2018-Present types-for-adobe contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Adobe

"Adobe" and "Audition" are trademarks of Adobe Inc. This project is not affiliated with or endorsed by Adobe.
It contains no Adobe code; it talks to Audition through the application's own extension and scripting interfaces.
