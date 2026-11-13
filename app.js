import ControlId from "./Controlid.js"

let i = new ControlId(
    'http://192.168.0.129',
    '***',
    '***'
)

let d = await i.logout()

console.log(d)