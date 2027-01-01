const { transformAsync } = require("@babel/core");
const { transform } = require("@svgr/core");

module.exports = function svgComponentLoader(source) {
    const callback = this.async();
    transform(source, {
        plugins: ["@svgr/plugin-jsx"],
        runtimeConfig: false,
    }, {
        componentName: "SvgComponent",
        filePath: this.resourcePath,
    }).then((code) => transformAsync(code, {
        babelrc: false,
        configFile: false,
        filename: this.resourcePath,
        plugins: ["@babel/plugin-transform-react-jsx"],
        sourceMaps: this.sourceMap,
    })).then((result) => {
        if (!result) throw new Error("SVG transformation produced no output");
        callback(null, result.code, result.map);
    }).catch(callback);
};
